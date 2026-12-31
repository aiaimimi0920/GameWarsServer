import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import {
  afterPublicationChecks,
  makeExecCtx,
  makeMemoryEdgeCache,
  seedPublishedWithHtml,
  withMockCaches,
} from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

const url = (pub) => `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;

test("边缘返回截断的 200 时复查在途整块，半块复用但短探测不等待", {
  timeout: 30000,
}, async (t) => {
  const f = await fixture({ identity: false });
  const entered = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const { ctx, drain } = makeExecCtx();
  let stalled = false;
  const timeout = setTimeout(() => {
    stalled = true;
    entered.resolve();
    opened.resolve();
    gate.resolve();
  }, 15000);
  try {
    const worker = await hostWorker();
    const html = "asset".repeat(8192);
    const a = await seedPublishedWithHtml(f, { slug: "delayed-range", html });
    const b = await seedPublishedWithHtml(f, { slug: "later-whole", html });
    const edge = makeMemoryEdgeCache();
    const reads = [];
    let lookups = 0;
    const cache = {
      ...edge.cache,
      async match(request) {
        if (!request.headers.has("Range")) return edge.cache.match(request);
        if (++lookups === 8) entered.resolve();
        await opened.promise;
        return new Response("short", { headers: { "Content-Length": String(html.length) } });
      },
    };
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 9, () => {}),
      OBJECTS: {
        async get(key, options) {
          assert.equal(key, `game-blobs/${a.sha}`);
          reads.push(options?.range ?? null);
          if (!options?.range) {
            opened.resolve();
            await gate.promise;
          }
          return f.bucket.get(key, options);
        },
      },
    };
    await withMockCaches(cache, async () => {
      const probe = async (start, length) => {
        const end = start + length - 1;
        const req = new Request(url(a), { headers: { Range: `bytes=${start}-${end}` } });
        const res = await worker.fetch(req, env, ctx);
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${html.length}`);
        assert.equal(res.headers.get("X-GameWars-Blob-Cache"), "MISS");
        assert.equal(await res.text(), html.slice(start, end + 1));
      };
      const ranges = Array.from({ length: 7 }, (_, i) => probe(i * 17 + 1, html.length / 2));
      const short = probe(html.length - 2, 2);
      await entered.promise;
      const whole = worker.fetch(new Request(url(b)), env, ctx);
      await short;
      gate.resolve();
      const [leader] = await Promise.all([whole, ...ranges]);
      assert.equal(leader.status, 200);
      assert.equal(await leader.text(), html);
      assert.equal(await drain(), 0);
      assert.equal(stalled, false);
      assert.equal(env.DB.checks, 9);
      assert.equal(lookups, 8);
      assert.equal(edge.stats().puts, 1);
      const hit = await worker.fetch(new Request(url(a)), env, ctx);
      assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(await hit.text(), html);
      t.diagnostic(
        `late whole: R2 GET=${reads.length} requested=${reads.reduce((n, r) => n + (r?.length ?? html.length), 0)}`,
      );
      assert.deepEqual(reads, [null, { offset: html.length - 2, length: 2 }]);
    });
  } finally {
    clearTimeout(timeout);
    opened.resolve();
    gate.resolve();
    await drain();
    await f.dispose();
  }
});

for (const missing of [false, true]) {
  const scenario = missing ? "回填失败后释放窗口并允许重试" : "后到的整读与完整 206 共享后台回填";
  test(`小块短探测等待时预算恢复，${scenario}`, { timeout: 30000 }, async (t) => {
    const f = await fixture({ identity: false });
    const held = makeExecCtx();
    const hold = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const { ctx, drain } = makeExecCtx();
    let stalled = false;
    const timeout = setTimeout(() => {
      stalled = true;
      hold.resolve();
      gate.resolve();
    }, 15000);
    try {
      const worker = await hostWorker();
      const html = "asset".repeat(8192);
      const a = await seedPublishedWithHtml(f, { slug: "tiny-first", html });
      const fill = await seedPublishedWithHtml(f, {
        slug: "hold-budget",
        html: "v".repeat(16 << 20),
      });
      const edge = makeMemoryEdgeCache();
      const cache = {
        ...edge.cache,
        async put(key, res) {
          if (key.url.endsWith(a.sha)) return edge.cache.put(key, res);
          await res.arrayBuffer();
          await hold.promise;
        },
      };
      const reads = [];
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 4, gate.resolve),
        OBJECTS: {
          async get(key, options) {
            assert.equal(key, `game-blobs/${a.sha}`);
            reads.push(options?.range ?? null);
            if (reads.length === 1) {
              hold.resolve();
              assert.equal(await held.drain(), 0);
            }
            if (!options?.range) {
              const fail = missing && reads.length === 2;
              await gate.promise;
              if (fail) return null;
            }
            return f.bucket.get(key, options);
          },
        },
      };
      await withMockCaches(cache, async () => {
        const filling = await worker.fetch(new Request(url(fill)), f.env, held.ctx);
        assert.equal(filling.status, 200);
        assert.equal((await filling.arrayBuffer()).byteLength, fill.bytes.length);
        const get = (range) =>
          worker.fetch(new Request(url(a), { headers: range ? { Range: range } : {} }), env, ctx);
        const first = await get("bytes=-2");
        assert.equal(first.status, 206);
        assert.equal(first.headers.get("Content-Range"), "bytes 40958-40959/40960");
        assert.equal(await first.text(), html.slice(-2));
        const expected = [{ offset: html.length - 2, length: 2 }, null];
        assert.deepEqual(reads, expected);
        const others = await Promise.all([get(), get("bytes=0-"), get("bytes=0-40959")]);
        for (const [i, res] of others.entries()) {
          if (missing) {
            assert.equal(res.status, 404);
            assert.match(await res.text(), /NOT_FOUND/);
            continue;
          }
          assert.equal(res.status, i ? 206 : 200);
          assert.equal(res.headers.get("Content-Range"), i ? "bytes 0-40959/40960" : null);
          assert.equal(await res.text(), html);
        }
        assert.equal(await drain(), 0);
        assert.equal(stalled, false);
        assert.equal(env.DB.checks, 4);
        t.diagnostic(
          `restored budget (missing=${missing}): R2 GET=${reads.length} requested=${reads.reduce((n, r) => n + (r?.length ?? html.length), 0)}`,
        );
        assert.deepEqual(reads, expected);
        if (missing) {
          assert.equal(edge.stats().puts, 0);
          const retry = await get();
          assert.equal(retry.status, 200);
          assert.equal(retry.headers.get("X-GameWars-Blob-Cache"), "MISS");
          assert.equal(await retry.text(), html);
          assert.equal(await drain(), 0);
          expected.push(null);
        }
        assert.equal(edge.stats().puts, 1);
        const hit = await get();
        assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
        assert.equal(await hit.text(), html);
        assert.deepEqual(reads, expected);
      });
    } finally {
      clearTimeout(timeout);
      hold.resolve();
      gate.resolve();
      await held.drain();
      await drain();
      await f.dispose();
    }
  });
}

for (const [scenario, limit, restore, missing] of [
  ["回填预算已满", "bytes"],
  ["无边缘缓存", null],
  ["等待 R2 时预算恢复", "bytes", "response"],
  ["首次整读在途且跟随者到达前预算恢复", "bytes", "followers"],
  ["首次整读在途且半块请求到达前预算恢复", "bytes", "ranges"],
  ["首次整读在途且跟随者到达前预算恢复，回源失败", "bytes", "followers", true],
  ["小块共享读槽已满但字节预算充足", "slots"],
]) {
  test(`小块并发读取：${scenario}，仍只回源一次`, {
    timeout: 30000,
  }, async (t) => {
    const f = await fixture({ identity: false });
    const hold = Promise.withResolvers();
    const opened = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const { ctx, drain } = makeExecCtx();
    let stalled = false;
    const timeout = setTimeout(() => {
      stalled = true;
      opened.resolve();
      gate.resolve();
      hold.resolve();
    }, 15000);
    try {
      const worker = await hostWorker();
      const html = "asset".repeat(8192);
      const a = await seedPublishedWithHtml(f, { slug: "small-a", html });
      const b = await seedPublishedWithHtml(f, { slug: "small-b", html });
      const fills = limit === "slots" ? 32 : limit === "bytes" ? 1 : 0;
      const ranges = restore === "ranges";
      const promote = restore === "followers" || ranges;
      const cachedAfterRead = !!restore || limit === "slots";
      const held = new Set();
      const edge = makeMemoryEdgeCache();
      const cache = limit
        ? {
            ...edge.cache,
            async put(key, res) {
              if (!key.url.endsWith(a.sha)) {
                held.add(key.url);
                await res.arrayBuffer();
                await hold.promise;
              } else {
                await edge.cache.put(key, res);
              }
            },
          }
        : undefined;
      const reads = [];
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 8, gate.resolve),
        OBJECTS: {
          async get(key, options) {
            assert.equal(key, `game-blobs/${a.sha}`);
            reads.push(options?.range ?? null);
            const fail = missing && reads.length === 1;
            opened.resolve();
            await gate.promise;
            if (fail) return null;
            if (restore === "response") {
              hold.resolve();
              assert.equal(await drain(), 0);
            }
            return f.bucket.get(key, options);
          },
        },
      };
      await withMockCaches(cache, async () => {
        for (let i = 0; i < fills; i++) {
          const fill = await seedPublishedWithHtml(f, {
            slug: `fill-${i}`,
            html: limit === "slots" ? `slot-${i}` : "v".repeat(16 << 20),
          });
          const res = await worker.fetch(new Request(url(fill)), f.env, ctx);
          assert.equal(res.status, 200);
          assert.equal((await res.arrayBuffer()).byteLength, fill.bytes.length);
        }
        if (limit === "bytes" && !restore) {
          // 复用已经占满的 16 MiB 预算；中等块从起点探测也只能读取所需的两个字节。
          const medium = await seedPublishedWithHtml(f, {
            slug: "medium-no-budget",
            html: `AB${"v".repeat(65535)}`,
          });
          const spans = [];
          const OBJECTS = {
            async get(key, opts) {
              spans.push(opts?.range ?? null);
              return f.bucket.get(key, opts);
            },
          };
          const req = new Request(url(medium), { headers: { Range: "bytes=0-1" } });
          const probe = await worker.fetch(req, { ...f.env, OBJECTS }, ctx);
          assert.equal(probe.status, 206);
          assert.equal(await probe.text(), "AB");
          assert.deepEqual(spans, [{ offset: 0, length: 2 }]);
        }
        const get = (pub, range) =>
          worker.fetch(new Request(url(pub), { headers: range ? { Range: range } : {} }), env, ctx);
        const first = get(a);
        await opened.promise;
        assert.equal(held.size, fills);
        if (promote) {
          hold.resolve();
          assert.equal(await drain(), 0);
        }
        const others = Array.from({ length: 7 }, (_, i) => {
          if (ranges) return get(b, `bytes=${i + 1}-${i + html.length / 2}`);
          return get(b, i % 2 ? "bytes=0-" : undefined);
        });
        const leader = await first;
        t.diagnostic(
          `checks=${env.DB.checks} R2 GET=${reads.length} requested=${reads.length * html.length}`,
        );
        assert.equal(env.DB.checks, 8);
        assert.equal(stalled, false, "test gates must complete without the safety timeout");
        if (missing) {
          for (const res of [leader, ...(await Promise.all(others))]) {
            assert.equal(res.status, 404);
            assert.match(await res.text(), /NOT_FOUND/);
          }
          assert.equal(await drain(), 0);
          assert.deepEqual(reads, [null]);
          assert.equal(edge.stats().puts, 0);
          const retry = await get(a);
          assert.equal(retry.headers.get("X-GameWars-Blob-Cache"), "MISS");
          assert.equal(await retry.text(), html);
          assert.equal(await drain(), 0);
          const hit = await get(b);
          assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
          assert.equal(await hit.text(), html);
          assert.equal(edge.stats().puts, 1);
          assert.deepEqual(reads, [null, null]);
          return;
        }
        assert.equal(leader.status, 200);
        assert.equal(
          leader.headers.get("X-GameWars-Blob-Cache"),
          cachedAfterRead && !promote ? "MISS" : null,
        );
        await leader.body.cancel();
        for (const [i, res] of (await Promise.all(others)).entries()) {
          if (ranges) {
            assert.equal(res.status, 206);
            assert.equal(res.headers.get("X-GameWars-Blob-Cache"), "MISS");
            assert.equal(res.headers.get("Content-Range"), `bytes ${i + 1}-${i + 20480}/40960`);
            assert.equal(await res.text(), html.slice(i + 1, i + 20481));
            continue;
          }
          assert.equal(res.status, i % 2 ? 206 : 200);
          assert.equal(
            res.headers.get("X-GameWars-Blob-Cache"),
            promote || (limit && i % 2) ? "MISS" : null,
          );
          assert.equal(res.headers.get("Content-Range"), i % 2 ? "bytes 0-40959/40960" : null);
          assert.equal(await res.text(), html);
        }
        assert.deepEqual(reads, [null]);
        hold.resolve();
        assert.equal(await drain(), 0);
        assert.equal(edge.stats().puts, cachedAfterRead ? 1 : 0);
        const next = await get(a);
        assert.equal(await next.text(), html);
        assert.equal(
          next.headers.get("X-GameWars-Blob-Cache"),
          cachedAfterRead ? "HIT" : limit ? "MISS" : null,
        );
        assert.equal(await drain(), 0);
        assert.equal(edge.stats().puts, limit ? 1 : 0);
        assert.deepEqual(reads, cachedAfterRead ? [null] : [null, null]);
        await f.db
          .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
          .bind(b.pubId)
          .run();
        assert.equal((await get(b)).status, 410);
        assert.equal(reads.length, cachedAfterRead ? 1 : 2);
      });
    } finally {
      clearTimeout(timeout);
      gate.resolve();
      hold.resolve();
      await drain();
      await f.dispose();
    }
  });
}

for (const truncated of [false, true]) {
  test(`${truncated ? "边缘忽略 Range 且整块截断" : "无边缘缓存"}的小块短探测仅合并覆盖的区间，不扩大回源`, {
    timeout: 15000,
  }, async (t) => {
    const f = await fixture({ identity: false });
    const gate = Promise.withResolvers();
    const opened = Promise.withResolvers();
    const { ctx, drain } = makeExecCtx();
    try {
      const worker = await hostWorker();
      const html = "asset".repeat(8192);
      const pub = await seedPublishedWithHtml(f, { slug: "short-probe", html });
      const reads = [];
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 4, gate.resolve),
        OBJECTS: {
          async get(key, options) {
            reads.push(options?.range);
            opened.resolve();
            await gate.promise;
            return f.bucket.get(key, options);
          },
        },
      };
      const cache = truncated
        ? {
            async match() {
              return new Response("short", { headers: { "Content-Length": String(html.length) } });
            },
          }
        : undefined;
      await withMockCaches(cache, async () => {
        const probe = async (start, end) => {
          const request = new Request(url(pub), { headers: { Range: `bytes=${start}-${end}` } });
          const res = await worker.fetch(request, env, ctx);
          assert.equal(res.status, 206);
          assert.equal(res.headers.get("X-GameWars-Blob-Cache"), truncated ? "MISS" : null);
          assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${html.length}`);
          assert.equal(await res.text(), html.slice(start, end + 1));
        };
        const first = probe(7, 38);
        await opened.promise;
        await Promise.all([first, probe(7, 38), probe(9, 24), probe(40, 55)]);
        assert.equal(env.DB.checks, 4);
        t.diagnostic(
          `checks=${env.DB.checks} R2 GET=${reads.length} requested=${reads.reduce((n, r) => n + r.length, 0)}`,
        );
        assert.deepEqual(reads, [
          { offset: 7, length: 32 },
          { offset: 40, length: 16 },
        ]);
        assert.equal(await drain(), 0);
      });
    } finally {
      gate.resolve();
      await drain();
      await f.dispose();
    }
  });
}
