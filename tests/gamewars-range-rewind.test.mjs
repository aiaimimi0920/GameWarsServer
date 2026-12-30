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

const size = 2 << 20;
const half = size / 2;
const tail = (3 * size) / 4;
const length = size / 16;
const rewind = tail - length;
const html =
  "X".repeat(half) + "A".repeat(rewind - half) + "B".repeat(length) + "C".repeat(size - tail);

test("回跳只补缺口：缓存过期则重取，回源或写入失败不破坏已命中尾窗", {
  timeout: 30000,
}, async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const pub = await seedPublishedWithHtml(f, { slug: "rewind-retry", html });
    const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
    for (const failure of [
      "expired",
      "changed",
      "wrong-start",
      "wrong-middle",
      "short-overlap",
      "long-overlap",
      "short-gap",
      "long-tail",
      "read-error",
      "write-error",
    ]) {
      const edge = makeMemoryEdgeCache();
      const { ctx, drain } = makeExecCtx();
      const reads = [];
      let fault = null;
      const env = {
        ...f.env,
        OBJECTS: {
          async get(key, opts) {
            const { offset, length } = opts.range;
            reads.push({ offset, length });
            if (offset === half && fault === "read-error") throw new Error("R2_UNAVAILABLE");
            if (offset === half && fault === "short-gap")
              return { size, range: opts.range, body: new Response("Q".repeat(length - 1)).body };
            if (
              offset === tail - length / 2 &&
              (fault === "short-overlap" || fault === "long-overlap")
            ) {
              // 第一段已足够填满待拼接的前缀，错误只出现在本应丢弃的重叠部分。
              const delta = fault === "short-overlap" ? -1 : 1;
              const body = new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array(length / 2).fill(66));
                  controller.enqueue(new Uint8Array(length / 2 + delta).fill(67));
                  controller.close();
                },
              });
              return { size, range: opts.range, body };
            }
            if (
              (offset === half && fault === "wrong-start") ||
              (offset === rewind && fault === "wrong-middle")
            )
              return {
                size,
                range: { offset: offset - 1, length },
                body: new Response("Q".repeat(length)).body,
              };
            return f.bucket.get(key, opts);
          },
        },
      };
      const cache = {
        async match(req) {
          const res = await edge.cache.match(req);
          if (!res || req.headers.has("Range")) return res;
          if (fault === "expired") {
            await res.body.cancel();
            return;
          }
          if (fault === "changed") res.headers.set("Content-Length", String(size - tail + 1));
          if (fault === "long-tail") {
            await res.body.cancel();
            return new Response("Q".repeat(size - tail + 1), { headers: res.headers });
          }
          return res;
        },
        async put(key, res) {
          if (fault === "write-error") throw new Error("CACHE_UNAVAILABLE");
          return edge.cache.put(key, res);
        },
      };
      const seek = async (start, count, expected) => {
        const end = start + count - 1;
        const res = await worker.fetch(
          new Request(url, { headers: { Range: `bytes=${start}-${end}` } }),
          env,
          ctx,
        );
        assert.equal(res.status, 206, failure);
        assert.equal(res.headers.get("X-GameWars-Blob-Cache"), expected, failure);
        assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${size}`);
        assert.ok((await res.text()) === html.slice(start, end + 1), failure);
        assert.equal(await drain(), 0);
      };
      await withFixedLengthStreamShim(() =>
        withMockCaches(cache, async () => {
          await seek(tail, length, "MISS");
          fault = failure;
          if (failure === "wrong-middle" || failure.endsWith("-overlap")) {
            const wrongStart = failure === "wrong-middle";
            const start = wrongStart ? rewind : tail - length / 2;
            const bad = await worker.fetch(
              new Request(url, { headers: { Range: `bytes=${start}-${start + length - 1}` } }),
              env,
              ctx,
            );
            if (wrongStart) {
              assert.ok(bad.status >= 500 && bad.status < 600);
              await bad.arrayBuffer();
            } else {
              assert.equal(bad.status, 206);
              await bad.body.cancel();
            }
            assert.equal(await drain(), 0);
            assert.equal(reads.length, wrongStart ? 2 : 3);
            if (wrongStart) assert.equal(edge.stats().puts, 1);
            else assert.deepEqual(reads.at(-1), { offset: half, length: start - half });
            assert.equal(edge.entries.values().next().value.bytes.length, size - tail, failure);
            fault = null;
            await seek(tail, length, "HIT");
            await seek(rewind, length, "MISS");
            await seek(half, size - half, "HIT");
            return;
          }
          await seek(rewind, length, "MISS");
          fault = null;
          const stale = failure === "expired" || failure === "changed";
          assert.deepEqual(
            reads,
            [
              { offset: tail, length: size - tail },
              { offset: rewind, length },
              { offset: half, length: stale ? size - half : rewind - half },
            ],
            failure,
          );
          await seek(tail, length, "HIT");
          if (!stale) {
            assert.equal(edge.entries.values().next().value.bytes.length, size - tail, failure);
            await seek(rewind, length, "MISS");
            assert.deepEqual(reads.at(-1), { offset: half, length: rewind - half });
          }
          await seek(tail - 1, 2, "HIT");
          await seek(half, size - half, "HIT");
          assert.equal(edge.entries.size, 1);
        }),
      );
    }
  } finally {
    await f.dispose();
  }
});

test("回跳前台不等慢缺口：重叠窗只补前段，取消不影响跟随者，分离窗不跳过缺口", {
  timeout: 20000,
}, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const pub = await seedPublishedWithHtml(f, { slug: "rewind-join", html });
    const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
    const gaps = [];
    for (const [start, join, gapEnd] of [
      [rewind, true, rewind],
      [rewind, false, rewind],
      [rewind - length, false, tail],
      [rewind + 1, false, rewind + 1],
      [tail - 65536, true, tail - 65536],
      [tail - 16384, false, tail - 16384],
      [tail - 16383, false, tail],
    ]) {
      const opened = Promise.withResolvers();
      const checked = Promise.withResolvers();
      const gap = Promise.withResolvers();
      // 读取完整旧尾段即可拼接，不能依赖 POP 能切出子区间。
      const edge = makeMemoryEdgeCache({ supportRange: start <= rewind });
      const { ctx, drain } = makeExecCtx();
      const reads = [];
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 3, checked.resolve),
        OBJECTS: {
          async get(key, opts) {
            reads.push(opts.range);
            if (opts.range.offset === start && join) {
              opened.resolve();
              await checked.promise;
            }
            if (opts.range.offset === half) await gap.promise;
            return f.bucket.get(key, opts);
          },
        },
      };
      const read = (offset, count = length) =>
        worker.fetch(
          new Request(url, { headers: { Range: `bytes=${offset}-${offset + count - 1}` } }),
          env,
          ctx,
        );
      await withFixedLengthStreamShim(() =>
        withMockCaches(edge.cache, async () => {
          await (await read(tail)).arrayBuffer();
          assert.equal(await drain(), 0);
          let cancelled;
          try {
            const first = read(start);
            if (join) await opened.promise;
            const follower = join && read(start);
            const front = await first;
            assert.equal(front.status, 206);
            if (join) cancelled = front.body.cancel();
            const delivered = follower ? await follower : front;
            assert.equal(delivered.status, 206);
            assert.ok((await delivered.text()) === html.slice(start, start + length));
          } finally {
            gap.resolve();
          }
          await cancelled;
          assert.equal(await drain(), 0);
          const hit = await read(half, size - half);
          assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
          assert.ok((await hit.text()) === html.slice(half));
          assert.equal(reads.length, 3);
          assert.deepEqual(reads.slice(0, 2), [
            { offset: tail, length: size - tail },
            { offset: start, length },
          ]);
          assert.equal(reads[2].offset, half);
          t.diagnostic(
            `rewind lead=${tail - start}, joined=${join}, R2 GET=2, requested bytes=${length + reads[2].length}`,
          );
          gaps.push([reads[2].length, gapEnd - half]);
        }),
      );
    }
    for (const [actual, expected] of gaps) assert.equal(actual, expected);
  } finally {
    await f.dispose();
  }
});

test("中点回跳复用相邻尾窗，过期或分离时只顺读一次", {
  timeout: 20000,
}, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const pub = await seedPublishedWithHtml(f, { slug: "rewind-half", html });
    const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
    const results = [];
    for (const [count, expire] of [
      [tail - half, false],
      [tail - half + length, false],
      [tail - half + length, true],
      [tail - half + length, "changed"],
      [tail - half + length, "error"],
      [tail - half + length, "slow"],
      [length, false],
    ]) {
      const edge = makeMemoryEdgeCache({ supportRange: false });
      const { ctx, drain } = makeExecCtx();
      const reads = [];
      let expired = false;
      const delivered = Promise.withResolvers();
      let cancelled = 0;
      const cache = {
        async match(req) {
          if (expired === true) return;
          if (expired === "slow" && !req.headers.has("Range")) {
            // 旧缓存必须等前台交付后才返回；不能让它拖住播放或泄漏迟到的流。
            await delivered.promise;
            return new Response(
              new ReadableStream({
                cancel() {
                  cancelled++;
                },
              }),
              {
                headers: { "Content-Length": String(size - tail) },
              },
            );
          }
          if (expired === "error" && !req.headers.has("Range"))
            throw new Error("CACHE_UNAVAILABLE");
          const res = await edge.cache.match(req);
          if (res && expired === "changed")
            res.headers.set("Content-Length", String(size - tail + 1));
          return res;
        },
        put: (req, res) => edge.cache.put(req, res),
      };
      const env = {
        ...f.env,
        OBJECTS: {
          async get(key, opts) {
            reads.push(opts.range);
            return f.bucket.get(key, opts);
          },
        },
      };
      const seek = async (offset, n, expected) => {
        const end = offset + n - 1;
        const res = await worker.fetch(
          new Request(url, { headers: { Range: `bytes=${offset}-${end}` } }),
          env,
          ctx,
        );
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Range"), `bytes ${offset}-${end}/${size}`);
        assert.equal(res.headers.get("X-GameWars-Blob-Cache"), expected);
        assert.ok((await res.text()) === html.slice(offset, end + 1));
        if (expired === "slow") delivered.resolve();
        assert.equal(await drain(), 0);
      };
      await withFixedLengthStreamShim(() =>
        withMockCaches(cache, async () => {
          await seek(tail, length, "MISS");
          assert.deepEqual(reads.pop(), { offset: tail, length: size - tail });
          expired = expire;
          await seek(half, count, "MISS");
          assert.equal(cancelled, expire === "slow" ? 1 : 0);
          expired = false;
          await seek(half, size - half, "HIT");
        }),
      );
      t.diagnostic(
        `midpoint count=${count} expired=${expire} GET=${reads.length} bytes=${reads.reduce((sum, r) => sum + r.length, 0)}`,
      );
      results.push(reads);
    }
    assert.deepEqual(results, [
      [{ offset: half, length: tail - half }],
      [{ offset: half, length: tail + length - half }],
      [{ offset: half, length: size - half }],
      [{ offset: half, length: size - half }],
      [{ offset: half, length: size - half }],
      [{ offset: half, length: size - half }],
      [{ offset: half, length: size - half }],
    ]);
  } finally {
    await f.dispose();
  }
});

for (const [start, count] of [
  [rewind, length],
  [rewind + length / 2, length],
  [half, tail - half],
  [half, tail - half + length],
]) {
  test(`workerd 回跳扩窗后可跨拼接点读取连续字节（${start} + ${count} B）`, {
    timeout: 20000,
  }, async () => {
    const f = await fixture();
    try {
      const pub = await seedPublishedWithHtml(f, { slug: "rewind-workerd", html });
      const seek = async (offset, count) => {
        const end = offset + count - 1;
        const res = await f.request("GET", `/v1/games/play/${pub.pubId}/index.html`, undefined, {
          token: null,
          headers: { Range: `bytes=${offset}-${end}` },
        });
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Range"), `bytes ${offset}-${end}/${size}`);
        assert.ok(res.body === html.slice(offset, end + 1));
        return res.headers.get("X-GameWars-Blob-Cache");
      };
      // 只用不会触发回填的探测观察 waitUntil 的完成，不靠固定延时推断缓存命中。
      const check = async (offset) => {
        for (let i = 0; i < 20; i++) if ((await seek(offset, 2)) === "HIT") return;
        assert.fail(`tail not cached at ${offset}`);
      };
      assert.equal(await seek(tail, length), "MISS");
      await check(tail);
      assert.equal(await seek(start, count), "MISS");
      await check(tail - 1);
      assert.equal(await seek(half, size - half), "HIT");
    } finally {
      await f.dispose();
    }
  });
}
