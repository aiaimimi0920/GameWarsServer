import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import {
  makeExecCtx,
  makeMemoryEdgeCache,
  seedPublishedWithHtml,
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
    for (const size of [65537, 262144, 262145]) {
      const html = `AB${"x".repeat(size - 4)}YZ`;
      const a = await seedPublishedWithHtml(f, { slug: `whole-a-${size}`, html });
      const b = await seedPublishedWithHtml(f, { slug: `whole-b-${size}`, html });
      const { ctx, drain } = makeExecCtx();
      const edge = makeMemoryEdgeCache();
      const gate = Promise.withResolvers();
      let reads = 0;
      let misses = 0;
      const env = {
        ...f.env,
        OBJECTS: {
          async get(key, opts) {
            assert.equal(opts?.range, undefined);
            reads++;
            await gate.promise;
            return f.bucket.get(key, opts);
          },
        },
      };
      await withMockCaches(
        {
          ...edge.cache,
          async match(req) {
            if (++misses === 8) setImmediate(gate.resolve);
            if (misses > 8) return edge.cache.match(req);
          },
        },
        async () => {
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
            `size=${size} concurrency=8 R2 GET=${reads} cache puts=${edge.stats().puts}`,
          );
          counts.push(reads);
          if (size <= 262144) assert.equal(edge.stats().puts, 1);
          const hit = await load(worker, b, env, ctx, "bytes=0-1");
          assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
          assert.equal(await hit.text(), "AB");
        },
      );
    }
    assert.deepEqual(counts, [1, 1, 8]);
  } finally {
    await f.dispose();
  }
});

test("整块流未结束时短探测独立返回，首位取消不打断等待者和缓存", { timeout: 15000 }, async () => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const tail = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `AB${"x".repeat(131068)}YZ`;
    const pub = await seedPublishedWithHtml(f, { slug: "whole-stream", html });
    const { ctx, drain } = makeExecCtx();
    const edge = makeMemoryEdgeCache();
    const started = Promise.withResolvers();
    const reads = [];
    let misses = 0;
    const env = {
      ...f.env,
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
    await withMockCaches(
      {
        ...edge.cache,
        async match() {
          if (++misses === 2) setImmediate(gate.resolve);
        },
      },
      async () => {
        const leader = load(worker, pub, env, ctx);
        await started.promise;
        const follower = load(worker, pub, env, ctx, "bytes=0-");
        const reader = (await leader).body.getReader();
        assert.deepEqual((await reader.read()).value, pub.bytes.slice(0, 2));
        const cancelled = reader.cancel();
        const probe = await load(worker, pub, env, ctx, "bytes=-2");
        assert.equal(probe.status, 206);
        assert.equal(await probe.text(), "YZ");
        tail.resolve();
        assert.ok((await (await follower).text()) === html);
        await cancelled;
        assert.equal(await drain(), 0);
        assert.equal(edge.stats().puts, 1);
        assert.deepEqual(reads, [null, { offset: html.length - 2, length: 2 }]);
      },
    );
  } finally {
    gate.resolve();
    tail.resolve();
    await f.dispose();
  }
});

test("workerd 并发读取 256 KiB 完整文件与短探测，正文和范围一致", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const html = Array.from({ length: 16 }, (_, i) =>
      String.fromCharCode(65 + i).repeat(16384),
    ).join("");
    const pub = await seedPublishedWithHtml(f, { slug: "whole-workerd", html });
    const url = `http://localhost/v1/games/play/${pub.pubId}/index.html`;
    await Promise.all(
      Array.from({ length: 8 }, async (_, i) => {
        const range = i % 2 ? "bytes=0-" : undefined;
        const res = await f.mf.dispatchFetch(url, { headers: range ? { Range: range } : {} });
        assert.equal(res.status, range ? 206 : 200);
        assert.equal(res.headers.get("Content-Range"), range ? "bytes 0-262143/262144" : null);
        assert.ok((await res.text()) === html);
      }),
    );
    const probe = await f.mf.dispatchFetch(url, { headers: { Range: "bytes=16383-16384" } });
    assert.equal(probe.status, 206);
    assert.equal(await probe.text(), "AB");
  } finally {
    await f.dispose();
  }
});
