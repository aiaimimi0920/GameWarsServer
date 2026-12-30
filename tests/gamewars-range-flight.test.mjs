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
      headers: { Range: range },
    }),
    env,
    ctx,
  );

test("并发不同子区间复用覆盖它们的首窗或续窗，不扩大回源范围", { timeout: 20000 }, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const html = Array.from({ length: 32 }, (_, i) =>
      String.fromCharCode(65 + i).repeat(16384),
    ).join("");
    const a = await seedPublishedWithHtml(f, { slug: "covered-a", html });
    const b = await seedPublishedWithHtml(f, { slug: "covered-b", html });
    const actual = [];
    for (const offset of [0, 131072]) {
      const { ctx, drain } = makeExecCtx();
      const edge = makeMemoryEdgeCache();
      const started = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const reads = [];
      let misses = 0;
      const cache = {
        ...edge.cache,
        async match() {
          misses++;
        },
      };
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 8, gate.resolve),
        OBJECTS: {
          async get(key, opts) {
            reads.push(opts?.range ?? null);
            started.resolve();
            await gate.promise;
            return f.bucket.get(key, opts);
          },
        },
      };
      const fetchWindow = async (pub, start, length) => {
        const end = start + length - 1;
        const res = await load(worker, pub, env, ctx, `bytes=${start}-${end}`);
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/524288`);
        assert.equal(res.headers.get("Content-Length"), String(length));
        assert.equal(await res.text(), html.slice(start, end + 1));
      };
      await withFixedLengthStreamShim(() =>
        withMockCaches(cache, async () => {
          const leader = fetchWindow(a, offset, 262144);
          await started.promise;
          const followers = [0, 1, 16384, 32768, 65536, 98304, 131072].map((delta) =>
            fetchWindow(b, offset + delta, 131072),
          );
          await Promise.all([leader, ...followers]);
          assert.equal(await drain(), 0);
          assert.equal(env.DB.checks, 8);
          assert.equal(misses, 1);
          assert.equal(edge.stats().puts, 1);
          t.diagnostic(
            `8 nested offset=${offset}: R2 GET=${reads.length}, requested bytes=${reads.reduce((n, r) => n + (r?.length ?? html.length), 0)}`,
          );
        }),
      );
      actual.push(reads);
    }
    assert.deepEqual(actual, [[null], [{ offset: 131072, length: 262144 }, null]]);
  } finally {
    await f.dispose();
  }
});

test("大文件稀疏跳读不回填，达到窗口阈值后回填并命中", { timeout: 20000 }, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    for (const [mib, threshold] of [
      [2, 131072],
      [8, 262144],
    ]) {
      const html = Array.from({ length: mib * 64 }, (_, i) =>
        String.fromCharCode(65 + (i % 26)).repeat(16384),
      ).join("");
      const pub = await seedPublishedWithHtml(f, { slug: `sparse-${mib}`, html });
      const reads = [];
      const env = {
        ...f.env,
        OBJECTS: {
          get(key, options) {
            reads.push(options?.range ?? null);
            return f.bucket.get(key, options);
          },
        },
      };
      const { ctx, drain } = makeExecCtx();
      const edge = makeMemoryEdgeCache();
      const seek = async (offset, length) => {
        const end = offset + length - 1;
        const res = await load(worker, pub, env, ctx, `bytes=${offset}-${end}`);
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Range"), `bytes ${offset}-${end}/${html.length}`);
        assert.equal(await res.text(), html.slice(offset, end + 1));
        assert.equal(await drain(), 0);
        return res.headers.get("X-GameWars-Blob-Cache");
      };
      await withMockCaches(edge.cache, async () => {
        const offset = html.length - 32768;
        assert.equal(await seek(offset, 32768), "MISS");
        t.diagnostic(
          `${mib} MiB sparse: R2 GET=${reads.length}, requested bytes=${reads.reduce((n, r) => n + (r?.length ?? html.length), 0)}`,
        );
        assert.deepEqual(reads, [{ offset, length: 32768 }]);
        assert.equal(edge.stats().puts, 0);
        assert.equal(await seek(12345, threshold - 1), "MISS");
        assert.equal(edge.stats().puts, 0);
        assert.equal(await seek(12345, threshold), "MISS");
        assert.equal(edge.stats().puts, 1);
        assert.equal(await seek(offset, 32768), "HIT");
        assert.deepEqual(reads, [
          { offset, length: 32768 },
          { offset: 12345, length: threshold - 1 },
          { offset: 12345, length: threshold },
          null,
        ]);
      });
    }
  } finally {
    await f.dispose();
  }
});

test("连续小窗按进度回填，不把随机跳读、尾段或跨桶区间算作连续", { timeout: 30000 }, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const step = 65536;
    const html = Array.from({ length: 32 }, (_, i) =>
      String.fromCharCode(65 + i).repeat(step),
    ).join("");
    const pub = await seedPublishedWithHtml(f, { slug: "sequential-range", html });
    const reads = [];
    const get = (key, opts) => {
      reads.push(opts?.range ?? null);
      return f.bucket.get(key, opts);
    };
    const env = { ...f.env, OBJECTS: { get } };
    const other = { ...f.env, OBJECTS: { get } };
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    const seek = async (i, source = env) => {
      const start = i * step;
      const end = start + step - 1;
      const res = await load(worker, pub, source, ctx, `bytes=${start}-${end}`);
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${html.length}`);
      assert.equal(await res.text(), html.slice(start, end + 1));
      assert.equal(await drain(), 0);
      return res.headers.get("X-GameWars-Blob-Cache");
    };
    await withMockCaches(edge.cache, async () => {
      for (const i of [1, 3, 5, 7, 2, 4, 6, 8, 23, 24, 25, 26, 27, 28, 29, 30, 31]) {
        assert.equal(await seek(i), "MISS");
      }
      for (let i = 1; i <= 8; i++) await seek(i, i <= 4 ? env : other);
      assert.equal(edge.stats().puts, 0);
      assert.equal(reads.length, 25);
      // 将相邻区间分在两个相隔超过 2 秒的批次，旧批次的进度不能触发回填。
      const clock = Date.now;
      try {
        Date.now = () => clock() - 3000;
        for (let i = 1; i <= 4; i++) await seek(i);
      } finally {
        Date.now = clock;
      }
      for (let i = 5; i <= 8; i++) await seek(i);
      assert.equal(edge.stats().puts, 0);
      reads.length = 0;
      const hits = [];
      for (let i = 1; i < 32; i++) {
        if ((await seek(i)) === "HIT") hits.push(i);
        if (i < 8) assert.equal(edge.stats().puts, 0);
      }
      t.diagnostic(
        `31 sequential: R2 GET=${reads.length}, requested bytes=${reads.reduce((n, r) => n + (r?.length ?? html.length), 0)}, HIT=${hits.length}`,
      );
      assert.equal(edge.stats().puts, 1);
      assert.deepEqual(reads, [
        ...Array.from({ length: 8 }, (_, i) => ({ offset: (i + 1) * step, length: step })),
        { offset: 9 * step, length: 23 * step },
      ]);
      assert.deepEqual(
        hits,
        Array.from({ length: 23 }, (_, i) => i + 9),
      );
      // 缓存的尾段不能冒充整块；跨切分点的区间仍需绝对偏移回源。
      assert.equal(await seek(8.5), "MISS");
      assert.equal(await seek(9), "HIT");
      assert.deepEqual(reads.at(-1), { offset: 8.5 * step, length: step });
      assert.equal(await seek(10, other), "MISS");
      assert.equal(await seek(10), "HIT");
      // 模拟另一实例用相同内容、不同起点的尾段覆盖该键。即便长度满足本次请求，
      // 相对 Content-Range 的总长也已变化，必须丢弃旧提示并回到绝对区间。
      const stored = edge.entries.values().next().value;
      assert.equal(stored.bytes.byteLength, 23 * step);
      stored.bytes = stored.bytes.subarray(step);
      assert.equal(await seek(11), "MISS");
      assert.deepEqual(reads.at(-1), { offset: 11 * step, length: step });
      for (let i = 1; i <= 8; i++) await seek(i);
      assert.equal(await seek(9), "HIT");
      edge.entries.clear();
      assert.equal(await seek(12), "MISS");
      assert.deepEqual(reads.at(-1), { offset: 12 * step, length: step });
    });
  } finally {
    await f.dispose();
  }
});

test("小于半窗、跨界和不同内容的请求不被慢续窗阻塞", { timeout: 15000 }, async () => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = "X".repeat(524288);
    const first = await seedPublishedWithHtml(f, { slug: "slow-seek", html });
    const other = await seedPublishedWithHtml(f, {
      slug: "other-seek",
      html: "Y".repeat(html.length),
    });
    const { ctx, drain } = makeExecCtx();
    const started = Promise.withResolvers();
    const reads = [];
    const env = {
      ...f.env,
      OBJECTS: {
        async get(key, options) {
          if (!options) return null;
          reads.push(options.range);
          if (reads.length === 1) {
            started.resolve();
            await gate.promise;
          }
          return f.bucket.get(key, options);
        },
      },
    };
    const seek = (pub, range) => load(worker, pub, env, ctx, range);
    const slow = seek(first, "bytes=131072-393215");
    await started.promise;
    const cases = [
      [first, 131072, 131071, "X"],
      [first, 131071, 131072, "X"],
      [first, 262145, 131072, "X"],
      [other, 196608, 131072, "Y"],
    ];
    for (const [pub, offset, length, ch] of cases) {
      const res = await seek(pub, `bytes=${offset}-${offset + length - 1}`);
      assert.equal(res.status, 206);
      assert.equal(await res.text(), ch.repeat(length));
      assert.deepEqual(reads.at(-1), { offset, length });
    }
    gate.resolve();
    assert.equal(await (await slow).text(), html.slice(131072, 393216));
    assert.equal(reads.length, 5);
    assert.equal(await drain(), 0);
  } finally {
    gate.resolve();
    await f.dispose();
  }
});

test("续窗隔离偏移、长度和桶；共享 404 后重试，完成后不保留正文", { timeout: 15000 }, async () => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = "A".repeat(32768) + "B".repeat(32768) + "C".repeat(262144);
    const pub = await seedPublishedWithHtml(f, { slug: "seek-isolation", html });
    const { ctx, drain } = makeExecCtx();
    const started = Promise.withResolvers();
    let misses = 0;
    const cache = {
      async match() {
        misses++;
      },
      async put(_, res) {
        await res.body.cancel();
      },
    };
    const reads = [];
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 5, gate.resolve),
      OBJECTS: {
        async get(key, options) {
          if (!options) return null;
          const { offset, length } = options.range;
          reads.push([offset, length]);
          const fail = reads.length === 1;
          started.resolve();
          await gate.promise;
          return fail ? null : f.bucket.get(key, options);
        },
      },
    };
    const other = { ...env, OBJECTS: f.bucket };
    const seek = (range, source = env) => load(worker, pub, source, ctx, range);
    await withMockCaches(cache, async () => {
      const range = "bytes=16384-32767";
      const first = seek(range);
      await started.promise;
      const [a, b, c, d, e] = await Promise.all([
        first,
        seek(range),
        seek("bytes=32768-49151"),
        seek("bytes=16384-32768"),
        seek(range, other),
      ]);
      assert.equal(a.status, 404);
      assert.equal(b.status, 404);
      assert.equal(await c.text(), html.slice(32768, 49152));
      assert.equal(await d.text(), html.slice(16384, 32769));
      assert.equal(await e.text(), html.slice(16384, 32768));
      assert.equal(env.DB.checks, 5);
      assert.equal(misses, 5, "共享失败的跟随者补查一次缓存");
      assert.equal(reads.length, 3);
      for (let i = 0; i < 2; i++) {
        const r = await seek(range);
        assert.equal(r.status, 206);
        assert.equal(await r.text(), html.slice(16384, 32768));
      }
      assert.equal(reads.length, 5);
      assert.equal(await drain(), 0);
    });
  } finally {
    gate.resolve();
    await f.dispose();
  }
});

test("续窗副本拒绝短读与超长，首个流未消费也能释放名额并重试", { timeout: 15000 }, async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const html = "X".repeat(524288);
    const pub = await seedPublishedWithHtml(f, { slug: "seek-failures", html });
    const { ctx, drain } = makeExecCtx();
    let gate, started, misses, length;
    let reads = 0;
    const env = {
      ...f.env,
      OBJECTS: {
        async get(_, options) {
          if (!options) return null;
          reads++;
          started.resolve();
          await gate.promise;
          return { size: html.length, body: new Response(html.slice(0, length)).body };
        },
      },
    };
    const cache = {
      async match() {
        misses++;
      },
    };
    const seek = () => load(worker, pub, env, ctx, "bytes=-16384");
    await withMockCaches(cache, async () => {
      for (length of [16383, 16385, 16384]) {
        misses = 0;
        started = Promise.withResolvers();
        gate = Promise.withResolvers();
        env.DB = afterPublicationChecks(f.db, 2, gate.resolve);
        const first = seek();
        await started.promise;
        const follower = await seek();
        const leader = await first;
        assert.equal(env.DB.checks, 2);
        assert.equal(misses, length === 16384 ? 1 : 2);
        assert.equal(leader.status, 206);
        if (length === 16384) {
          assert.equal(follower.status, 206);
          assert.equal(await follower.text(), html.slice(-16384));
        } else {
          assert.equal(follower.status, 503);
          assert.deepEqual(await follower.json(), { error: "SERVICE_UNAVAILABLE" });
        }
        await leader.body.cancel();
      }
      assert.equal(reads, 3);
      assert.equal(await drain(), 0);
    });
  } finally {
    await f.dispose();
  }
});

test("并发冷续窗只开一次精确 Range，首个读者可提前返回或取消", { timeout: 15000 }, async (t) => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const tail = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `${"A".repeat(131072)}${"B".repeat(262143)}Y${"Z".repeat(131072)}`;
    const a = await seedPublishedWithHtml(f, { slug: "seek-a", html });
    const b = await seedPublishedWithHtml(f, { slug: "seek-b", html });
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    const reads = [];
    let misses = 0;
    const started = Promise.withResolvers();
    const cache = {
      ...edge.cache,
      async match(req) {
        misses++;
        return edge.cache.match(req);
      },
    };
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 8, gate.resolve),
      OBJECTS: {
        async get(key, options) {
          const range = options?.range;
          reads.push(range ?? null);
          if (!range) {
            await tail.promise;
            return f.bucket.get(key);
          }
          started.resolve();
          await gate.promise;
          return {
            size: html.length,
            body: new ReadableStream({
              async start(controller) {
                controller.enqueue(a.bytes.slice(range.offset, range.offset + 10));
                await tail.promise;
                controller.enqueue(a.bytes.slice(range.offset + 10, range.offset + range.length));
                controller.close();
              },
            }),
          };
        },
      },
    };
    const seek = (pub) => load(worker, pub, env, ctx, "bytes=131072-393215");
    await withMockCaches(cache, async () => {
      const leader = seek(a);
      await started.promise;
      const followers = Array.from({ length: 7 }, (_, i) => seek(i % 2 ? a : b));
      const first = await leader;
      assert.equal(first.status, 206);
      const reader = first.body.getReader();
      assert.deepEqual((await reader.read()).value, a.bytes.slice(131072, 131082));
      const cancelled = reader.cancel();
      tail.resolve();
      for (const res of await Promise.all(followers)) {
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Range"), "bytes 131072-393215/524288");
        assert.equal(await res.text(), html.slice(131072, 393216));
      }
      await cancelled;
      assert.equal(await drain(), 0);
      t.diagnostic(
        `8 seek misses: R2 GET=${reads.length}, requested bytes=${reads.reduce((n, r) => n + (r?.length ?? html.length), 0)}`,
      );
      assert.deepEqual(reads, [{ offset: 131072, length: 262144 }, null]);
      assert.equal(edge.stats().puts, 1);
      assert.equal(env.DB.checks, 8);
      assert.equal(misses, 1);
      const hit = await seek(b);
      assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(await hit.text(), html.slice(131072, 393216));
    });
  } finally {
    gate.resolve();
    tail.resolve();
    await f.dispose();
  }
});
