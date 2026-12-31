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

test("冷启动整块并发共读：跨发布的 200 和完整 206 保持各自响应头", {
  timeout: 20000,
}, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const counts = [];
    for (const size of [65537, 262144, 262145, 524288, 524289]) {
      const html = `AB${"x".repeat(size - 4)}YZ`;
      const a = await seedPublishedWithHtml(f, { slug: `whole-a-${size}`, html });
      const b = await seedPublishedWithHtml(f, { slug: `whole-b-${size}`, html });
      const { ctx, drain } = makeExecCtx();
      const edge = makeMemoryEdgeCache();
      const gate = Promise.withResolvers();
      let reads = 0;
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.env.DB, 8, gate.resolve),
        OBJECTS: {
          async get(key, opts) {
            assert.equal(opts?.range, undefined);
            reads++;
            await gate.promise;
            return f.bucket.get(key, opts);
          },
        },
      };
      await withMockCaches(edge.cache, async () => {
        await Promise.all(
          Array.from({ length: 8 }, async (_, i) => {
            const range = i % 2 ? "bytes=0-" : undefined;
            const res = await load(worker, i < 4 ? a : b, env, ctx, range);
            assert.equal(res.status, range ? 206 : 200);
            assert.equal(
              res.headers.get("Content-Range"),
              range ? `bytes 0-${size - 1}/${size}` : null,
            );
            assert.equal(res.headers.get("Content-Length"), String(size));
            assert.ok((await res.text()) === html);
          }),
        );
        assert.equal(await drain(), 0);
        t.diagnostic(
          `size=${size} concurrency=8 checks=${env.DB.checks} R2 GET=${reads} bytes=${reads * size} cache puts=${edge.stats().puts}`,
        );
        assert.equal(env.DB.checks, 8);
        counts.push(reads);
        if (size <= 524288) assert.equal(edge.stats().puts, 1);
        const hit = await load(worker, b, env, ctx, "bytes=0-1");
        assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
        assert.equal(await hit.text(), "AB");
      });
    }
    assert.deepEqual(counts, [1, 1, 1, 1, 8]);
  } finally {
    await f.dispose();
  }
});

test("整块流复用大子区间但不拖慢短探测，首位取消不打断等待者和缓存", {
  timeout: 15000,
}, async (t) => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const tail = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `AB${"x".repeat(65534)}${"y".repeat(65534)}YZ`;
    const pub = await seedPublishedWithHtml(f, { slug: "whole-stream", html });
    const { ctx, drain } = makeExecCtx();
    const edge = makeMemoryEdgeCache();
    const started = Promise.withResolvers();
    const reads = [];
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 3, gate.resolve),
      OBJECTS: {
        async get(key, opts) {
          reads.push(opts?.range ?? null);
          if (opts?.range) return f.bucket.get(key, opts);
          started.resolve();
          await gate.promise;
          return {
            size: html.length,
            body: new ReadableStream({
              async start(controller) {
                controller.enqueue(pub.bytes.slice(0, 2));
                await tail.promise;
                controller.enqueue(pub.bytes.slice(2));
                controller.close();
              },
            }),
          };
        },
      },
    };
    const cache = {
      ...edge.cache,
      async match(req) {
        if (req.headers.get("Range") !== "bytes=65536-131071") return edge.cache.match(req);
        return new Response(html.slice(65536), {
          status: 206,
          headers: { "Content-Range": "bytes 65536-131071/131072", "Content-Length": "65536" },
        });
      },
    };
    await withMockCaches(cache, async () => {
      const leader = load(worker, pub, env, ctx);
      await started.promise;
      const follower = load(worker, pub, env, ctx, "bytes=0-");
      const covered = load(worker, pub, env, ctx, "bytes=32768-98303");
      const reader = (await leader).body.getReader();
      assert.deepEqual((await reader.read()).value, pub.bytes.slice(0, 2));
      const cancelled = reader.cancel();
      // 整读也覆盖这一半，但现成的边缘命中无需等整读结束。
      const cached = await load(worker, pub, env, ctx, "bytes=65536-");
      assert.equal(cached.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(await cached.text(), html.slice(65536));
      const probe = await load(worker, pub, env, ctx, "bytes=-2");
      assert.equal(probe.status, 206);
      assert.equal(await probe.text(), "YZ");
      const smaller = await load(worker, pub, env, ctx, "bytes=0-65534");
      assert.equal(await smaller.text(), html.slice(0, 65535));
      tail.resolve();
      const middle = await covered;
      assert.equal(middle.status, 206);
      assert.equal(middle.headers.get("Content-Range"), "bytes 32768-98303/131072");
      assert.equal(await middle.text(), html.slice(32768, 98304));
      assert.ok((await (await follower).text()) === html);
      await cancelled;
      assert.equal(await drain(), 0);
      assert.equal(edge.stats().puts, 1);
      t.diagnostic(
        `whole mixed: R2 GET=${reads.length}, bytes=${reads.reduce((n, r) => n + (r?.length ?? html.length), 0)}`,
      );
      assert.deepEqual(reads, [
        null,
        { offset: html.length - 2, length: 2 },
        { offset: 0, length: 65535 },
      ]);
    });
  } finally {
    gate.resolve();
    tail.resolve();
    await f.dispose();
  }
});

test("中等块并发短探测和非首窗只读一次局部并回填一次整块", { timeout: 20000 }, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const html = Array.from({ length: 8 }, (_, i) =>
      String.fromCharCode(65 + i).repeat(16384),
    ).join("");
    const pub = await seedPublishedWithHtml(f, { slug: "medium-ranges", html });
    const costs = [];
    for (const [offset, length] of [
      [html.length - 2, 2],
      [32768, 32768],
    ]) {
      const { ctx, drain } = makeExecCtx();
      const edge = makeMemoryEdgeCache();
      const gate = Promise.withResolvers();
      const started = Promise.withResolvers();
      const delayed = Promise.withResolvers();
      const reads = [];
      let misses = 0;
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
      await withMockCaches(
        {
          ...edge.cache,
          async match(req) {
            const snapshot = await edge.cache.match(req);
            // 保留查询发起时的 MISS；若重复查缓存，模拟慢查询在第一次回填后才返回。
            if (!snapshot && ++misses > 1) await delayed.promise;
            return snapshot;
          },
        },
        async () => {
          const end = offset + length - 1;
          const check = async (start) => {
            const res = await load(worker, pub, env, ctx, `bytes=${start}-${end}`);
            assert.equal(res.status, 206);
            assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${html.length}`);
            assert.equal(await res.text(), html.slice(start, end + 1));
          };
          const leader = check(offset);
          await started.promise;
          const followers = Array.from({ length: 7 }, (_, i) =>
            check(length > 2 && i % 2 ? offset + length / 2 : offset),
          );
          try {
            await leader;
            assert.equal(await drain(), 0);
          } finally {
            delayed.resolve();
          }
          await Promise.all(followers);
          assert.equal(await drain(), 0);
          assert.equal(env.DB.checks, 8);
          const hit = await load(worker, pub, env, ctx, "bytes=0-1");
          assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
          assert.equal(await hit.text(), "AA");
          t.diagnostic(
            `medium length=${length} concurrency=8 match=${misses} R2 GET=${reads.length} puts=${edge.stats().puts}`,
          );
          costs.push({ reads, misses, puts: edge.stats().puts });
        },
      );
    }
    assert.deepEqual(costs, [
      { reads: [{ offset: html.length - 2, length: 2 }, null], misses: 1, puts: 1 },
      { reads: [{ offset: 32768, length: 32768 }, null], misses: 1, puts: 1 },
    ]);
  } finally {
    await f.dispose();
  }
});

test("短探测触发的中等整块回填允许随后到达的 200 和 206 加入", { timeout: 20000 }, async (t) => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `AB${"x".repeat(65534)}${"y".repeat(65534)}YZ`;
    const pub = await seedPublishedWithHtml(f, { slug: "medium-warming", html });
    const { ctx, drain } = makeExecCtx();
    const edge = makeMemoryEdgeCache();
    const reads = [];
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 4, gate.resolve),
      OBJECTS: {
        async get(key, opts) {
          reads.push(opts?.range ?? null);
          if (!opts?.range) await gate.promise;
          return f.bucket.get(key, opts);
        },
      },
    };
    await withMockCaches(edge.cache, async () => {
      // 前两个短探测不等待回填，且不为复用而扩大 R2 读取范围。
      assert.equal(await (await load(worker, pub, env, ctx, "bytes=-2")).text(), "YZ");
      assert.deepEqual(reads, [{ offset: html.length - 2, length: 2 }, null]);
      assert.equal(await (await load(worker, pub, env, ctx, "bytes=0-1")).text(), "AB");
      const [full, half] = await Promise.all([
        load(worker, pub, env, ctx),
        load(worker, pub, env, ctx, "bytes=65536-"),
      ]);
      assert.equal(full.status, 200);
      assert.equal(await full.text(), html);
      assert.equal(half.status, 206);
      assert.equal(half.headers.get("Content-Range"), "bytes 65536-131071/131072");
      assert.equal(await half.text(), html.slice(65536));
      assert.equal(await drain(), 0);
      assert.equal(edge.stats().puts, 1);
      const hit = await load(worker, pub, env, ctx);
      assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(await hit.text(), html);
      t.diagnostic(
        `medium warming: R2 GET=${reads.length}, bytes=${reads.reduce((n, r) => n + (r?.length ?? html.length), 0)}`,
      );
      assert.deepEqual(reads, [
        { offset: html.length - 2, length: 2 },
        null,
        { offset: 0, length: 2 },
      ]);
    });
  } finally {
    gate.resolve();
    await f.dispose();
  }
});

for (const length of [2, 65536]) {
  test(`中等块 ${length} B 首窗、子窗和整读共享一次回源，首窗不等尾段`, { timeout: 20000 }, (t) =>
    checkPrefix(t, length),
  );
}

async function checkPrefix(t, length) {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const tail = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `AB${"x".repeat(65534)}${"y".repeat(65534)}YZ`;
    const pub = await seedPublishedWithHtml(f, { slug: `prefix-whole-${length}`, html });
    const { ctx, drain } = makeExecCtx();
    const edge = makeMemoryEdgeCache();
    const started = Promise.withResolvers();
    const reads = [];
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 6, gate.resolve),
      OBJECTS: {
        async get(key, opts) {
          reads.push(opts?.range ?? null);
          if (opts?.range) return f.bucket.get(key, opts);
          started.resolve();
          await gate.promise;
          return {
            size: html.length,
            body: new ReadableStream({
              async start(controller) {
                controller.enqueue(pub.bytes.slice(0, length));
                await tail.promise;
                controller.enqueue(pub.bytes.slice(length));
                controller.close();
              },
            }),
          };
        },
      },
    };
    let matches = 0;
    const cache = {
      ...edge.cache,
      async match(req) {
        matches++;
        return edge.cache.match(req);
      },
    };
    await withFixedLengthStreamShim(() =>
      withMockCaches(cache, async () => {
        const check = async (start, end) => {
          const range = start === undefined ? undefined : `bytes=${start}-${end}`;
          const res = await load(worker, pub, env, ctx, range);
          assert.equal(res.status, range ? 206 : 200);
          assert.equal(
            res.headers.get("Content-Range"),
            range ? `bytes ${start}-${end}/131072` : null,
          );
          assert.ok((await res.text()) === (range ? html.slice(start, end + 1) : html));
        };
        const leader = check(0, length - 1);
        await started.promise;
        const late = Promise.all([check(), check(0, 131071), check(65536, 131071)]);
        const early = Promise.all([leader, check(0, length - 1), check(length / 2, length - 1)]);
        await gate.promise;
        // 回归时也释放上游，避免被整读阻塞的首窗让夹具永久挂起。
        let stalled = false;
        const deadline = setTimeout(() => {
          stalled = true;
          tail.resolve();
        }, 3000);
        try {
          await early;
        } finally {
          clearTimeout(deadline);
          tail.resolve();
        }
        await late;
        assert.equal(await drain(), 0);
        assert.equal(edge.stats().puts, 1);
        t.diagnostic(
          `prefix ${length} B: 6 requests D1=${env.DB.checks}, match=${matches}, R2 GET=${reads.length}, bytes=${reads.reduce((n, r) => n + (r?.length ?? html.length), 0)}`,
        );
        assert.deepEqual(reads, [null]);
        assert.equal(env.DB.checks, 6);
        // 仅首个请求和必须优先尝试边缘命中的半块请求查缓存。
        assert.equal(matches, 2);
        assert.equal(stalled, false);
      }),
    );
  } finally {
    gate.resolve();
    tail.resolve();
    await f.dispose();
  }
}

test("workerd 并发读取 256 和 512 KiB 完整文件与短探测，正文和范围一致", {
  timeout: 20000,
}, async () => {
  const f = await fixture();
  try {
    for (const length of [16, 32]) {
      const html = Array.from({ length }, (_, i) => String.fromCharCode(65 + i).repeat(16384)).join(
        "",
      );
      const size = html.length;
      const pub = await seedPublishedWithHtml(f, { slug: `whole-workerd-${size}`, html });
      const url = `http://localhost/v1/games/play/${pub.pubId}/index.html`;
      await Promise.all(
        Array.from({ length: 8 }, async (_, i) => {
          const range = i % 2 ? "bytes=0-" : undefined;
          const res = await f.mf.dispatchFetch(url, { headers: range ? { Range: range } : {} });
          assert.equal(res.status, range ? 206 : 200);
          assert.equal(
            res.headers.get("Content-Range"),
            range ? `bytes 0-${size - 1}/${size}` : null,
          );
          assert.ok((await res.text()) === html);
        }),
      );
      const probe = await f.mf.dispatchFetch(url, { headers: { Range: "bytes=16383-16384" } });
      assert.equal(probe.status, 206);
      assert.equal(await probe.text(), "AB");
    }
  } finally {
    await f.dispose();
  }
});
