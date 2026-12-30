import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import {
  afterPublicationChecks,
  makeExecCtx,
  makeMemoryEdgeCache,
  seedPublishedWithHtml,
  withFixedLengthStreamShim,
  withMockCaches,
} from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

const load = (worker, pub, env, ctx, range) =>
  worker.fetch(
    new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
      headers: range ? { Range: range } : {},
    }),
    env,
    ctx,
  );

test("慢缓存查询不能让后到的整读错过在途响应", {
  timeout: 20000,
}, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const counts = [];
    for (const size of [65537, 262144, 262145, 524288]) {
      const html = `AB${"m".repeat(size - 4)}YZ`;
      const pub = await seedPublishedWithHtml(f, { slug: `whole-late-${size}`, html });
      const { ctx, drain } = makeExecCtx();
      const edge = makeMemoryEdgeCache();
      const started = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const release = Promise.withResolvers();
      let reads = 0;
      let matches = 0;
      let done = false;
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 3, gate.resolve),
        OBJECTS: {
          async get(key, opts) {
            assert.equal(key, `game-blobs/${pub.sha}`);
            assert.equal(opts?.range, undefined);
            reads++;
            started.resolve();
            await gate.promise;
            return { size, body: new Response(pub.bytes).body };
          },
        },
      };
      const cache = {
        ...edge.cache,
        async match(req) {
          if (done) return edge.cache.match(req);
          // 后两次查询若在回填前发出，直到首请求交付后才返回当时的 MISS。
          if (++matches > 1) await release.promise;
        },
      };
      await withMockCaches(cache, async () => {
        const leader = load(worker, pub, env, ctx);
        await started.promise;
        const followers = [load(worker, pub, env, ctx), load(worker, pub, env, ctx, "bytes=0-")];
        try {
          const first = await leader;
          assert.equal(first.status, 200);
          assert.ok((await first.text()) === html);
          assert.equal(await drain(), 0);
        } finally {
          release.resolve();
        }
        for (const [i, res] of (await Promise.all(followers)).entries()) {
          assert.equal(res.status, i ? 206 : 200);
          assert.equal(res.headers.get("Content-Range"), i ? `bytes 0-${size - 1}/${size}` : null);
          assert.equal(res.headers.get("Content-Length"), String(size));
          assert.ok((await res.text()) === html);
        }
        assert.equal(await drain(), 0);
        assert.equal(env.DB.checks, 3);
        done = true;
        const hit = await load(worker, pub, env, ctx);
        assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
        assert.ok((await hit.text()) === html);
        const puts = edge.stats().puts;
        t.diagnostic(`late whole size=${size} match=${matches} R2 GET=${reads} puts=${puts}`);
        counts.push([matches, reads, puts]);
      });
    }
    assert.deepEqual(counts, Array(4).fill([1, 1, 1]));
  } finally {
    await f.dispose();
  }
});

test("共享整读失败只补查一次缓存，错误长度不能覆盖原始 404", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const html = "r".repeat(524288);
    const pub = await seedPublishedWithHtml(f, { slug: "whole-fallback", html });
    for (const valid of [true, false]) {
      const { ctx, drain } = makeExecCtx();
      const started = Promise.withResolvers();
      const gate = Promise.withResolvers();
      let reads = 0;
      let matches = 0;
      let failed = false;
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 2, gate.resolve),
        OBJECTS: {
          async get() {
            reads++;
            started.resolve();
            await gate.promise;
            failed = true;
            return null;
          },
        },
      };
      const cache = {
        async match() {
          matches++;
          if (!failed) return;
          const size = html.length - (valid ? 0 : 1);
          return new Response(html.slice(0, size), { headers: { "Content-Length": String(size) } });
        },
      };
      await withMockCaches(cache, async () => {
        const first = load(worker, pub, env, ctx);
        await started.promise;
        const second = load(worker, pub, env, ctx, "bytes=0-");
        const [leader, follower] = await Promise.all([first, second]);
        assert.equal(leader.status, 404);
        await leader.body.cancel();
        assert.equal(follower.status, valid ? 206 : 404);
        if (valid) {
          assert.equal(follower.headers.get("X-GameWars-Blob-Cache"), "HIT");
          assert.equal(follower.headers.get("Content-Range"), "bytes 0-524287/524288");
          assert.ok((await follower.text()) === html);
        } else await follower.body.cancel();
        assert.equal(await drain(), 0);
        assert.deepEqual([env.DB.checks, matches, reads], [2, 2, 1]);
      });
    }
  } finally {
    await f.dispose();
  }
});

test("整读共用 16 个名额：双槽不能挤占最后一槽，满额仍能加入，读完释放", {
  timeout: 30000,
}, async (t) => {
  const f = await fixture();
  let gate = Promise.withResolvers();
  t.signal.addEventListener("abort", () => gate.resolve(), { once: true });
  try {
    const worker = await hostWorker();
    const { ctx, drain } = makeExecCtx();
    const pubs = await Promise.all(
      Array.from({ length: 11 }, (_, i) =>
        seedPublishedWithHtml(f, {
          slug: `whole-weight-${i}`,
          html: String.fromCharCode(65 + i).repeat(i < 8 ? 524288 : 262144),
        }),
      ),
    );
    const reads = new Map();
    const bucket = {
      async get(key, opts) {
        assert.equal(opts?.range, undefined);
        reads.set(key, (reads.get(key) ?? 0) + 1);
        await gate.promise;
        return f.bucket.get(key);
      },
    };
    const pending = [];
    // 逐批等发布查询和加入操作完成，但始终不放行任何 R2 响应头。
    async function queue(indices, range) {
      const done = Promise.withResolvers();
      const DB = afterPublicationChecks(f.db, indices.length, done.resolve);
      for (const i of indices) {
        const pub = pubs[i];
        const res = load(worker, pub, { ...f.env, DB, OBJECTS: bucket }, ctx, range);
        pending.push({ res, pub, range });
      }
      await done.promise;
    }
    async function release() {
      gate.resolve();
      await Promise.all(
        pending.splice(0).map(async ({ res, pub, range }) => {
          const response = await res;
          assert.equal(response.status, range ? 206 : 200);
          const bytes = new Uint8Array(await response.arrayBuffer());
          assert.deepEqual(bytes, range ? pub.bytes.subarray(0, 16384) : pub.bytes);
        }),
      );
      assert.equal(await drain(), 0);
    }
    await queue([0, 1, 2, 3, 4, 5, 6, 8]); // 7 × 2 + 1
    await queue([7, 7]); // 双槽不足，直接流式读
    await queue([9, 9]); // 单槽刚好够用
    await queue([0, 1, 2, 3, 4, 5, 6, 8]); // 满额也能加入
    await withFixedLengthStreamShim(async () => {
      const edge = makeMemoryEdgeCache();
      await withMockCaches(edge.cache, async () => {
        await queue([10], "bytes=0-16383"); // 首窗回填也不能超额登记整读
        await queue([10]);
        await release();
      });
    });
    const counts = pubs.map((p) => reads.get(`game-blobs/${p.sha}`));
    t.diagnostic(`mixed slots: R2 GET per key=${counts.join(",")}`);
    assert.deepEqual(counts, [1, 1, 1, 1, 1, 1, 1, 2, 1, 1, 2]);
    // 同桶原键须重新读；八组都只新增一次 GET，证明所有名额均已释放。
    gate = Promise.withResolvers();
    const wide = [0, 1, 2, 3, 4, 5, 6, 7];
    await queue([...wide, ...wide]);
    await release();
    for (const i of wide) assert.equal(reads.get(`game-blobs/${pubs[i].sha}`), counts[i] + 1);
  } finally {
    gate.resolve();
    await f.dispose();
  }
});

test("双槽整读不阻塞半块跳读和异桶请求；首位取消仍交付并回填", { timeout: 20000 }, async (t) => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const tail = Promise.withResolvers();
  t.signal.addEventListener(
    "abort",
    () => {
      gate.resolve();
      tail.resolve();
    },
    { once: true },
  );
  try {
    const worker = await hostWorker();
    const { ctx, drain } = makeExecCtx();
    const html = "A".repeat(262144) + "B".repeat(262144);
    const pub = await seedPublishedWithHtml(f, { slug: "whole-independent", html });
    const started = Promise.withResolvers();
    const reads = [];
    const env = {
      ...f.env,
      OBJECTS: {
        async get(key, opts) {
          reads.push(opts?.range ?? null);
          if (opts?.range) return f.bucket.get(key, opts);
          started.resolve();
          await gate.promise;
          const body = new ReadableStream({
            async start(output) {
              output.enqueue(pub.bytes.slice(0, 32));
              await tail.promise;
              output.enqueue(pub.bytes.slice(32));
              output.close();
            },
          });
          return { size: html.length, body };
        },
      },
    };
    const edge = makeMemoryEdgeCache();
    await withMockCaches(edge.cache, async () => {
      const leader = load(worker, pub, env, ctx);
      await started.promise;
      const following = { ...env, DB: afterPublicationChecks(f.db, 1, gate.resolve) };
      const follower = load(worker, pub, following, ctx, "bytes=0-");
      const res = await leader;
      const reader = res.body.getReader();
      assert.deepEqual((await reader.read()).value, pub.bytes.slice(0, 32));
      const cancelled = reader.cancel();
      let stalled = false;
      const timer = setTimeout(() => {
        stalled = true;
        tail.resolve();
      }, 5000);
      try {
        const partial = await load(worker, pub, env, ctx, "bytes=262144-");
        assert.equal(partial.status, 206);
        assert.ok((await partial.text()) === html.slice(262144));
        const other = await load(worker, pub, { ...env, OBJECTS: f.bucket }, ctx);
        assert.ok((await other.text()) === html);
        assert.equal(stalled, false, "半块跳读和异桶请求不能等整块收完");
        assert.equal(edge.stats().puts, 0, "共享正文完整校验之前不交给缓存");
      } finally {
        clearTimeout(timer);
        tail.resolve();
      }
      const full = await follower;
      assert.equal(full.status, 206);
      assert.ok((await full.text()) === html);
      await cancelled;
      assert.equal(await drain(), 0);
      assert.deepEqual(reads, [null, { offset: 262144, length: 262144 }]);
      assert.equal(edge.stats().puts, 1);
      const hit = await load(worker, pub, env, ctx);
      assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.ok((await hit.text()) === html);
    });
  } finally {
    gate.resolve();
    tail.resolve();
    await f.dispose();
  }
});

test("双槽回填接纳完整 GET 和完整 206，首窗与独立跳读不等尾段", {
  timeout: 20000,
}, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const html = Array.from({ length: 32 }, (_, i) =>
      String.fromCharCode(65 + i).repeat(16384),
    ).join("");
    const pub = await seedPublishedWithHtml(f, { slug: "wide-warm", html });
    const rounds = [];
    for (const [offset, truncated] of [
      [0, false],
      [131072, false],
      [0, true],
      [131072, true],
    ]) {
      const { ctx, drain } = makeExecCtx();
      const edge = makeMemoryEdgeCache();
      const gate = Promise.withResolvers();
      const started = Promise.withResolvers();
      const tail = Promise.withResolvers();
      const reads = [];
      let short = truncated;
      t.signal.addEventListener(
        "abort",
        () => {
          started.resolve();
          gate.resolve();
          tail.resolve();
        },
        { once: true },
      );
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 3, gate.resolve),
        OBJECTS: {
          async get(key, opts) {
            reads.push(opts?.range ?? null);
            if (opts?.range) return f.bucket.get(key, opts);
            started.resolve();
            await gate.promise;
            const body = new ReadableStream({
              async start(out) {
                out.enqueue(pub.bytes.slice(0, 65536));
                await tail.promise;
                out.enqueue(pub.bytes.slice(65536, short ? -1 : undefined));
                out.close();
              },
            });
            return { size: html.length, body };
          },
        },
      };
      await withFixedLengthStreamShim(() =>
        withMockCaches(edge.cache, async () => {
          const part = load(worker, pub, env, ctx, `bytes=${offset}-${offset + 65535}`);
          await started.promise;
          const whole = load(worker, pub, env, ctx);
          const fullRange = load(worker, pub, env, ctx, "bytes=0-");
          await gate.promise;
          try {
            const res = await part;
            assert.equal(res.status, 206);
            assert.equal(
              res.headers.get("Content-Range"),
              `bytes ${offset}-${offset + 65535}/524288`,
            );
            assert.equal(await res.text(), html.slice(offset, offset + 65536));
            const seek = await load(worker, pub, env, ctx, "bytes=262144-");
            assert.equal(seek.status, 206);
            assert.ok((await seek.text()) === html.slice(262144));
            assert.equal(env.DB.checks, 4);
            assert.equal(edge.stats().puts, 0);
          } finally {
            tail.resolve();
          }
          for (const [pending, status] of [
            [whole, 200],
            [fullRange, 206],
          ]) {
            const res = await pending;
            if (truncated) {
              assert.equal(res.status, 503);
              await res.body.cancel();
              continue;
            }
            assert.equal(res.status, status);
            assert.equal(
              res.headers.get("Content-Range"),
              status === 200 ? null : "bytes 0-524287/524288",
            );
            assert.equal(res.headers.get("Content-Length"), "524288");
            assert.ok((await res.text()) === html);
          }
          assert.equal(await drain(), 0);
          if (truncated) {
            assert.equal(edge.stats().puts, 0);
            assert.equal(reads.filter((r) => r === null).length, 1);
            short = false;
            const retry = await load(worker, pub, env, ctx);
            assert.equal(retry.status, 200);
            assert.ok((await retry.text()) === html);
            assert.equal(await drain(), 0);
            assert.equal(reads.filter((r) => r === null).length, 2);
          }
          assert.equal(edge.stats().puts, 1);
          const hit = await load(worker, pub, env, ctx);
          assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
          assert.ok((await hit.text()) === html);
          assert.equal(env.DB.checks, truncated ? 6 : 5);
          if (truncated) return;
          const bytes = reads.reduce((n, r) => n + (r?.length ?? html.length), 0);
          t.diagnostic(
            `wide warm offset=${offset} checks=${env.DB.checks} R2 GET=${reads.length} bytes=${bytes} puts=${edge.stats().puts}`,
          );
          rounds.push(reads);
        }),
      );
    }
    const half = { offset: 262144, length: 262144 };
    assert.deepEqual(rounds, [
      [null, half],
      [{ offset: 131072, length: 65536 }, null, half],
    ]);
  } finally {
    await f.dispose();
  }
});

test("双槽失败不留副本，404、短读和超长响应不污染缓存，后续重试成功", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const { ctx, drain } = makeExecCtx();
    const html = "x".repeat(262145);
    const pub = await seedPublishedWithHtml(f, { slug: "whole-retry", html });
    const edge = makeMemoryEdgeCache();
    let reads = 0;
    let gate;
    const bucket = {
      async get() {
        const round = ++reads;
        await gate.promise;
        if (round === 1) return null;
        const length = html.length + (round === 2 ? -1 : round === 3 ? 1 : 0);
        return { size: html.length, body: new Response("x".repeat(length)).body };
      },
    };
    await withMockCaches(edge.cache, async () => {
      for (let round = 1; round <= 4; round++) {
        gate = Promise.withResolvers();
        const started = Promise.withResolvers();
        const env = {
          ...f.env,
          OBJECTS: bucket,
          DB: afterPublicationChecks(f.db, 1, started.resolve),
        };
        const first = load(worker, pub, env, ctx);
        await started.promise;
        const next = { ...env, DB: afterPublicationChecks(f.db, 1, gate.resolve) };
        const [leader, follower] = await Promise.all([first, load(worker, pub, next, ctx)]);
        assert.equal(leader.status, round === 1 ? 404 : 200);
        await leader.body.cancel();
        assert.equal(follower.status, [404, 503, 503, 200][round - 1]);
        if (round === 4) assert.ok((await follower.text()) === html);
        else await follower.body.cancel();
        assert.equal(await drain(), 0);
        assert.equal(reads, round);
        assert.equal(edge.stats().puts, round === 4 ? 1 : 0);
      }
    });
  } finally {
    await f.dispose();
  }
});
