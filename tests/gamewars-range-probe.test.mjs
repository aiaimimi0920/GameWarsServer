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

test("大块相同首尾探测并发合并，区间和发布状态互不串用", { timeout: 15000 }, async (t) => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `AB${"x".repeat(512 * 1024 - 4)}YZ`;
    const pubs = await Promise.all(
      ["probe-one", "probe-two"].map((slug) => seedPublishedWithHtml(f, { slug, html })),
    );
    const reads = [];
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 8, gate.resolve),
      OBJECTS: {
        async get(key, options) {
          reads.push(options?.range);
          await gate.promise;
          return f.bucket.get(key, options);
        },
      },
    };
    const { ctx, drain } = makeExecCtx();
    const edge = makeMemoryEdgeCache();
    const read = (pub, range) =>
      worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: range },
        }),
        env,
        ctx,
      );
    await withMockCaches(edge.cache, async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => read(pubs[i % 2], i < 4 ? "bytes=0-1" : "bytes=-2")),
      );
      for (const [i, res] of results.entries()) {
        assert.equal(res.status, 206);
        assert.equal(
          res.headers.get("Content-Range"),
          i < 4 ? "bytes 0-1/524288" : "bytes 524286-524287/524288",
        );
        assert.equal(await res.text(), i < 4 ? "AB" : "YZ");
      }
      assert.equal(await drain(), 0);
      assert.equal(env.DB.checks, 8);
      t.diagnostic(
        `8 probes: R2 GET=${reads.length}, bytes=${reads.reduce((sum, r) => sum + r.length, 0)}`,
      );
      assert.deepEqual(
        reads.map((r) => r.offset).sort((a, b) => a - b),
        [0, html.length - 2],
      );
      assert.ok(reads.every((r) => r.length === 2));
      assert.equal(edge.stats().puts, 0);
      await f.db
        .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
        .bind(pubs[0].pubId)
        .run();
      assert.equal((await read(pubs[0], "bytes=0-1")).status, 410);
      assert.equal(await (await read(pubs[1], "bytes=0-1")).text(), "AB");
      assert.equal(reads.length, 3, "完成后不保留探测结果");
    });
  } finally {
    gate.resolve();
    await f.dispose();
  }
});

test("并发嵌套短探测只复用同桶内完全覆盖且不超过两倍的窗口", { timeout: 15000 }, async (t) => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = "0123456789ABCDEF".repeat(32768);
    const pub = await seedPublishedWithHtml(f, { slug: "nested-probes", html });
    const reads = [];
    const started = Promise.withResolvers();
    const get = async (key, options) => {
      reads.push(options.range);
      started.resolve();
      await gate.promise;
      return f.bucket.get(key, options);
    };
    const DB = afterPublicationChecks(f.db, 11, gate.resolve);
    const env = { ...f.env, DB, OBJECTS: { get } };
    const other = { ...env, OBJECTS: { get } };
    const { ctx, drain } = makeExecCtx();
    const read = async (start, length, source = env) => {
      const end = start + length - 1;
      const res = await worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: `bytes=${start}-${end}` },
        }),
        source,
        ctx,
      );
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${html.length}`);
      assert.equal(await res.text(), html.slice(start, end + 1));
    };
    const offset = html.length - 8200;
    let misses = 0;
    await withMockCaches(
      {
        async match() {
          misses++;
        },
      },
      async () => {
        const first = read(offset, 8192);
        await started.promise;
        await Promise.all([
          first,
          ...Array.from({ length: 7 }, (_, i) => read(offset + i * 617, 4096)),
          read(offset + 3, 4095),
          read(offset + 4097, 4096),
          read(offset + 7, 4096, other),
        ]);
        assert.equal(await drain(), 0);
        const nested = reads.filter(
          (r) => r.offset <= offset + 3702 && (r.offset - offset) % 617 === 0,
        );
        t.diagnostic(
          `8 nested probes: R2 GET=${nested.length}, bytes=${nested.reduce((sum, r) => sum + r.length, 0)}; 11 requests: match=${misses}`,
        );
        assert.equal(DB.checks, 11);
        assert.equal(misses, 4, "仅发起者及未覆盖、过小或跨桶的探测查缓存");
        assert.deepEqual(nested, [{ offset, length: 8192 }]);
        assert.deepEqual(
          reads.slice(1).sort((a, b) => a.offset - b.offset),
          [
            { offset: offset + 3, length: 4095 },
            { offset: offset + 7, length: 4096 },
            { offset: offset + 4097, length: 4096 },
          ],
        );
        await read(offset, 8192);
        assert.equal(reads.length, 5, "探测结束后不保留正文");
      },
    );
  } finally {
    gate.resolve();
    await f.dispose();
  }
});

test("大块探测拒绝短读和超长响应，失败后可重新读取", async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const pub = await seedPublishedWithHtml(f, {
      slug: "probe-retry",
      html: `OK${"x".repeat(300000)}`,
    });
    const { ctx, drain } = makeExecCtx();
    let calls = 0;
    const env = {
      ...f.env,
      OBJECTS: {
        get(key, options) {
          calls++;
          if (calls === 1) return null;
          if (calls <= 3)
            return { size: pub.bytes.length, body: new Response(calls === 2 ? "O" : "OK!").body };
          return f.bucket.get(key, options);
        },
      },
    };
    const load = () =>
      worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: "bytes=0-1" },
        }),
        env,
        ctx,
      );
    assert.equal((await load()).status, 404);
    for (const failure of ["短读", "超长"]) {
      const res = await load();
      assert.equal(res.status, 503, failure);
      assert.deepEqual(await res.json(), { error: "SERVICE_UNAVAILABLE" });
    }
    assert.equal(await (await load()).text(), "OK");
    assert.equal(calls, 4);
    assert.equal(await drain(), 0);
  } finally {
    await f.dispose();
  }
});

test("忽略 Range 的超限或截断整块只回源所需字节，不复用错误内容", async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const { ctx, drain } = makeExecCtx();
    for (const size of [65536, 65537]) {
      const pub = await seedPublishedWithHtml(f, {
        slug: `ignored-${size}`,
        html: `ok${"a".repeat(size - 2)}`,
      });
      const reads = [];
      const env = {
        ...f.env,
        OBJECTS: {
          get(key, options) {
            reads.push(options?.range);
            return f.bucket.get(key, options);
          },
        },
      };
      const cache = {
        async match() {
          return new Response("x".repeat(size === 65536 ? size - 1 : size), {
            headers: { "Content-Length": String(size) },
          });
        },
      };
      await withMockCaches(cache, async () => {
        const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
        const res = await worker.fetch(
          new Request(url, { headers: { Range: "bytes=0-1" } }),
          env,
          ctx,
        );
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("X-GameWars-Blob-Cache"), "MISS");
        assert.equal(await res.text(), "ok");
        assert.equal(await drain(), 0);
        assert.deepEqual(reads, [{ offset: 0, length: 2 }]);
      });
    }
  } finally {
    await f.dispose();
  }
});

test("冷前缀与回填共读一次 R2，首段和 206 结束都不等尾部", { timeout: 15000 }, async (t) => {
  await checkColdPrefix(t, 512 * 1024);
  await checkColdPrefix(t, 8 * 1024 * 1024);
});

async function checkColdPrefix(t, size) {
  const f = await fixture();
  const rest = Promise.withResolvers();
  const tail = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const length = size / 2;
    const html = `AB${"x".repeat(size - 4)}YZ`;
    const pub = await seedPublishedWithHtml(f, { slug: "cold-prefix", html });
    const reads = [];
    const env = {
      ...f.env,
      OBJECTS: {
        async get(key, options) {
          reads.push(options?.range?.length ?? size);
          if (options?.range) return f.bucket.get(key, options);
          return {
            size,
            body: new ReadableStream({
              async start(controller) {
                controller.enqueue(pub.bytes.slice(0, 2));
                await rest.promise;
                controller.enqueue(pub.bytes.slice(2, length + 42));
                await tail.promise;
                controller.enqueue(pub.bytes.slice(length + 42));
                controller.close();
              },
            }),
          };
        },
      },
    };
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    const read = (range) =>
      worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: range },
        }),
        env,
        ctx,
      );
    await withFixedLengthStreamShim(() =>
      withMockCaches(edge.cache, async () => {
        const res = await read(`bytes=0-${length - 1}`);
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Range"), `bytes 0-${length - 1}/${size}`);
        assert.equal(res.headers.get("Content-Length"), String(length));
        const reader = res.body.getReader();
        const first = await reader.read();
        assert.equal(Buffer.from(first.value).subarray(0, 2).toString(), "AB");
        rest.resolve();
        const chunks = [first.value];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
        assert.equal(Buffer.concat(chunks).toString(), html.slice(0, length));
        tail.resolve();
        assert.equal(await drain(), 0);
        const hit = await read("bytes=-2");
        assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
        assert.equal(await hit.text(), "YZ");
        t.diagnostic(
          `cold prefix ${length}/${size}: R2 GET=${reads.length}, requested bytes=${reads.reduce((a, b) => a + b, 0)}`,
        );
        assert.deepEqual(reads, [size]);
      }),
    );
  } finally {
    rest.resolve();
    tail.resolve();
    await f.dispose();
  }
}

test("冷首窗失败与划走均释放回填预算，缓存失败不影响播放", { timeout: 15000 }, async () => {
  await checkPrefixRetry(16384);
  await checkPrefixRetry(262145);
});

async function checkPrefixRetry(length) {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const html = `AB${"x".repeat(300000)}YZ`;
    const pub = await seedPublishedWithHtml(f, { slug: "prefix-retry", html });
    const cancelled = new AbortController();
    const reads = [];
    const env = {
      ...f.env,
      OBJECTS: {
        async get(key, options) {
          reads.push(options?.range);
          if (reads.length === 1) return null;
          if (reads.length === 2) return { size: 2, body: new Response("AB").body };
          if (reads.length === 3) cancelled.abort();
          return f.bucket.get(key, options);
        },
      },
    };
    const edge = makeMemoryEdgeCache();
    let puts = 0;
    const cache = {
      ...edge.cache,
      async put(key, res) {
        if (++puts === 1) {
          await res.body.cancel();
          throw new Error("CACHE_UNAVAILABLE");
        }
        return edge.cache.put(key, res);
      },
    };
    const { ctx, drain } = makeExecCtx();
    const load = (signal) =>
      worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: `bytes=0-${length - 1}` },
          signal,
        }),
        env,
        ctx,
      );
    await withFixedLengthStreamShim(() =>
      withMockCaches(cache, async () => {
        assert.equal((await load()).status, 404);
        assert.equal((await load()).status, 503);
        const abandoned = await load(cancelled.signal);
        assert.equal(abandoned.status, 206);
        await abandoned.body.cancel();
        assert.equal(await drain(), 0);
        assert.equal(puts, 0);
        for (const state of ["MISS", "MISS", "HIT"]) {
          const res = await load();
          assert.equal(res.headers.get("X-GameWars-Blob-Cache"), state);
          assert.equal(await res.text(), html.slice(0, length));
          assert.equal(await drain(), 0);
        }
        assert.equal(puts, 2);
        assert.deepEqual(reads, Array(5).fill(undefined));
      }),
    );
  } finally {
    await f.dispose();
  }
}

test("workerd 冷首窗保留定长 206 和精确边界", async () => {
  const f = await fixture();
  try {
    for (const [start, end] of [
      [0, 65536],
      [0, 262144],
      [2, 65537],
      [1024, 263168],
    ]) {
      const html = `AB${"x".repeat(2 * end - 1)}YZ`;
      const pub = await seedPublishedWithHtml(f, { slug: `stream-range-${end}`, html });
      const res = await f.request("GET", `/v1/games/play/${pub.pubId}/index.html`, undefined, {
        token: null,
        headers: { Range: `bytes=${start}-${end}` },
      });
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("X-GameWars-Blob-Cache"), "MISS");
      assert.equal(res.headers.get("Content-Length"), String(end - start + 1));
      assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${html.length}`);
      assert.equal(res.body, html.slice(start, end + 1));
    }
  } finally {
    await f.dispose();
  }
});

test("大文件冷探测只读请求区间，进入连续读取后再回填，热探测仍复用缓存", async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const pub = await seedPublishedWithHtml(f, {
      slug: "range-probe",
      html: `AB${"x".repeat(8 * 1024 * 1024 - 4)}YZ`,
    });
    const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
    const reads = [];
    const cancelled = new AbortController();
    const env = {
      ...f.env,
      OBJECTS: {
        get(key, options) {
          reads.push(options?.range?.length ?? pub.bytes.length);
          if (options?.range?.offset === 4096) cancelled.abort();
          return f.bucket.get(key, options);
        },
      },
    };
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    await withMockCaches(edge.cache, async () => {
      async function fetchRange(range, cache) {
        const res = await worker.fetch(new Request(url, { headers: { Range: range } }), env, ctx);
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("X-GameWars-Blob-Cache"), cache);
        const text = await res.text();
        assert.equal(await drain(), 0);
        return text;
      }
      assert.equal(await fetchRange("bytes=0-1", "MISS"), "AB");
      assert.deepEqual(reads, [2]);
      assert.equal(await fetchRange("bytes=-2", "MISS"), "YZ");
      assert.deepEqual(reads, [2, 2]);
      assert.equal(edge.stats().puts, 0);

      // 模拟等待 R2 时用户划走；即便读取区间已达阈值，也不应再发起额外整块请求。
      const abandoned = await worker.fetch(
        new Request(url, { headers: { Range: "bytes=4096-266239" }, signal: cancelled.signal }),
        env,
        ctx,
      );
      assert.equal(abandoned.status, 206);
      await abandoned.body.cancel();
      assert.equal(await drain(), 0);
      assert.deepEqual(reads, [2, 2, 262144]);
      assert.equal(edge.stats().puts, 0);

      const stream = await withFixedLengthStreamShim(() => fetchRange("bytes=0-16383", "MISS"));
      assert.equal(stream.length, 16384);
      assert.equal(edge.stats().puts, 1);
      assert.equal(await fetchRange("bytes=0-1", "HIT"), "AB");
      assert.equal(await fetchRange("bytes=-2", "HIT"), "YZ");
      assert.deepEqual(reads, [2, 2, 262144, pub.bytes.length]);
    });
  } finally {
    await f.dispose();
  }
});
