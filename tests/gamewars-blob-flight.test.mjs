import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import {
  makeExecCtx,
  makeMemoryEdgeCache,
  seedPublishedWithHtml,
  withFixedLengthStreamShim,
  withMockCaches,
} from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

const url = (pub) => `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;

test("并发冷首窗跨发布共用一次回源，首个读者取消不阻塞其他读者", { timeout: 15000 }, async (t) => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const tail = Promise.withResolvers();
  const middle = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `AB${"x".repeat(512 * 1024 - 4)}YZ`;
    const length = 256 * 1024;
    const a = await seedPublishedWithHtml(f, { slug: "prefix-one", html });
    const b = await seedPublishedWithHtml(f, { slug: "prefix-two", html });
    const reads = [];
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    let misses = 0;
    const cache = {
      ...edge.cache,
      async match(req) {
        const hit = await edge.cache.match(req);
        if (!hit && ++misses === 8) gate.resolve();
        if (!hit && misses === 9) setImmediate(middle.resolve);
        return hit;
      },
    };
    const started = Promise.withResolvers();
    const env = {
      ...f.env,
      OBJECTS: {
        async get(key, options) {
          reads.push(options?.range?.length ?? html.length);
          started.resolve();
          await gate.promise;
          if (options?.range) return f.bucket.get(key, options);
          return {
            size: html.length,
            body: new ReadableStream({
              async start(controller) {
                controller.enqueue(a.bytes.slice(0, 1024));
                await middle.promise;
                controller.enqueue(a.bytes.slice(1024, length + 19));
                await tail.promise;
                controller.enqueue(a.bytes.slice(length + 19));
                controller.close();
              },
            }),
          };
        },
      },
    };
    const load = (pub) =>
      worker.fetch(
        new Request(url(pub), { headers: { Range: `bytes=0-${length - 1}` } }),
        env,
        ctx,
      );
    await withFixedLengthStreamShim(() =>
      withMockCaches(cache, async () => {
        const leader = load(a);
        await started.promise;
        const followers = Array.from({ length: 7 }, (_, i) => load(i % 2 ? a : b));
        const first = await leader;
        assert.equal(first.status, 206);
        // R2 已给出响应头，首窗还没收完；晚到的读者应加入已有副本。
        followers.push(load(b));
        const cancelled = first.body.cancel();
        for (const res of await Promise.all(followers)) {
          assert.equal(res.status, 206);
          assert.equal(res.headers.get("Content-Range"), `bytes 0-${length - 1}/${html.length}`);
          assert.equal(await res.text(), html.slice(0, length));
        }
        tail.resolve();
        await cancelled;
        assert.equal(await drain(), 0);
        t.diagnostic(
          `9 prefix misses: R2 GET=${reads.length}, requested bytes=${reads.reduce((a, b) => a + b, 0)}`,
        );
        assert.deepEqual(reads, [html.length]);
        assert.equal(edge.stats().puts, 1);
        await f.db
          .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
          .bind(a.pubId)
          .run();
        assert.equal((await load(a)).status, 410);
        const hot = await load(b);
        assert.equal(hot.headers.get("X-GameWars-Blob-Cache"), "HIT");
        assert.equal(await hot.text(), html.slice(0, length));
      }),
    );
  } finally {
    gate.resolve();
    middle.resolve();
    tail.resolve();
    await f.dispose();
  }
});

test("首窗不串桶、不串区间，共享的 404 不残留", { timeout: 15000 }, async () => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = "a".repeat(300000);
    const pub = await seedPublishedWithHtml(f, { slug: "prefix-isolation", html });
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    const started = Promise.withResolvers();
    const reads = [];
    const bucket = {
      async get(key, options) {
        reads.push(options?.range?.length ?? html.length);
        if (reads.length === 1) {
          started.resolve();
          await gate.promise;
          return null;
        }
        return f.bucket.get(key, options);
      },
    };
    let matches = 0;
    const cache = {
      ...edge.cache,
      async match(req) {
        const hit = await edge.cache.match(req);
        if (++matches === 4) gate.resolve();
        return hit;
      },
    };
    const load = (length = 16384, objects = bucket) =>
      worker.fetch(
        new Request(url(pub), { headers: { Range: `bytes=0-${length - 1}` } }),
        { ...f.env, OBJECTS: objects },
        ctx,
      );
    await withFixedLengthStreamShim(() =>
      withMockCaches(cache, async () => {
        const first = load();
        await started.promise;
        const other = await load(32768);
        assert.equal(await other.text(), html.slice(0, 32768));
        const separate = await load(16384, { ...bucket });
        assert.equal(await separate.text(), html.slice(0, 16384));
        const joined = load();
        assert.deepEqual(
          (await Promise.all([first, joined])).map((r) => r.status),
          [404, 404],
        );
        assert.equal(await drain(), 0);
        assert.equal(edge.stats().puts, 0);
        const retry = await load();
        assert.equal(retry.status, 206);
        assert.equal(await retry.text(), html.slice(0, 16384));
        assert.equal(await drain(), 0);
        assert.deepEqual(reads, [html.length, 32768, 16384, html.length]);
        assert.equal(edge.stats().puts, 1);
      }),
    );
  } finally {
    gate.resolve();
    await f.dispose();
  }
});

// 等每个请求独立完成发布校验再放行回源，不依赖跟随者是否访问 Cache API。
function afterPublicationChecks(db, count, done) {
  let checked = 0;
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      if (!sql.includes("FROM game_publications p")) return stmt;
      return {
        bind(...args) {
          const bound = stmt.bind(...args);
          return {
            async first(...cols) {
              const row = await bound.first(...cols);
              if (++checked === count) setImmediate(done);
              return row;
            },
          };
        },
      };
    },
  };
}

test("跨发布小块冷读只回源一次，保留各自状态与下架检查", { timeout: 15000 }, async (t) => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const write = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = "asset".repeat(8192);
    const pubs = [];
    for (let i = 0; i < 8; i++) {
      pubs.push(await seedPublishedWithHtml(f, { slug: `cold-${i}`, html }));
    }
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    let reads = 0;
    let misses = 0;
    const started = Promise.withResolvers();
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, pubs.length, gate.resolve),
      OBJECTS: {
        async get(...args) {
          reads++;
          started.resolve();
          await gate.promise;
          return f.bucket.get(...args);
        },
      },
    };
    const cache = {
      ...edge.cache,
      async match(req) {
        const hit = await edge.cache.match(req);
        if (!hit) misses++;
        return hit;
      },
      async put(...args) {
        await write.promise;
        return edge.cache.put(...args);
      },
    };
    await withMockCaches(cache, async () => {
      const fetch = (pub, i) =>
        worker.fetch(
          new Request(url(pub), { headers: i % 2 ? { Range: "bytes=0-" } : {} }),
          env,
          ctx,
        );
      const first = fetch(pubs[0], 0);
      await started.promise;
      const responses = await Promise.all([
        first,
        ...pubs.slice(1).map((pub, i) => fetch(pub, i + 1)),
      ]);
      for (const [i, res] of responses.entries()) {
        assert.equal(res.status, i % 2 ? 206 : 200);
        assert.equal(
          res.headers.get("Content-Range"),
          i % 2 ? `bytes 0-${html.length - 1}/${html.length}` : null,
        );
        assert.match(res.headers.get("Content-Security-Policy"), /sandbox allow-scripts/);
        assert.equal(await res.text(), html);
      }
      // 同块仍在回填中，条件请求、非法区间和已下架发布均不能直接取得共享字节。
      const conditional = new Request(url(pubs[0]), {
        headers: { "If-None-Match": responses[0].headers.get("ETag") },
      });
      assert.equal((await worker.fetch(conditional, env, ctx)).status, 304);
      const invalid = new Request(url(pubs[0]), { headers: { Range: "bytes=999999-" } });
      assert.equal((await worker.fetch(invalid, env, ctx)).status, 416);
      await f.db
        .prepare("UPDATE game_publications SET state = 'unlisted' WHERE id = ?")
        .bind(pubs[0].pubId)
        .run();
      assert.equal((await worker.fetch(new Request(url(pubs[0])), env, ctx)).status, 410);
      write.resolve();
      assert.equal(await drain(), 0);
      t.diagnostic(`${misses} cold misses, ${reads} R2 GET, ${edge.stats().puts} cache puts`);
      assert.equal(misses, 1);
      assert.equal(reads, 1);
      assert.equal(edge.stats().puts, 1);
      const hot = await worker.fetch(new Request(url(pubs[1])), env, ctx);
      assert.equal(hot.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(await hot.text(), html);
      assert.equal(reads, 1);
    });
  } finally {
    write.resolve();
    gate.resolve();
    await f.dispose();
  }
});

test("同一小块并发局部 Range 只回源一次，缓存忽略 Range 时仍精确切片", {
  timeout: 15000,
}, async (t) => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `${"abcdefghijklmno".repeat(4096)}END`;
    const pub = await seedPublishedWithHtml(f, { slug: "range-share", html });
    const edge = makeMemoryEdgeCache({ supportRange: false });
    const { ctx, drain } = makeExecCtx();
    const reads = [];
    const env = {
      ...f.env,
      OBJECTS: {
        async get(key, options) {
          reads.push(options?.range?.length ?? pub.bytes.length);
          await gate.promise;
          return f.bucket.get(key, options);
        },
      },
    };
    const specs = [
      ["bytes=0-1", 0, 2],
      ["bytes=-3", html.length - 3, 3],
      ["bytes=124-4220", 124, 4097],
      ["bytes=49152-", 49152, html.length - 49152],
    ];
    let lookups = 0;
    const cache = {
      ...edge.cache,
      async match(req) {
        const hit = await edge.cache.match(req);
        if (++lookups === specs.length) gate.resolve();
        // 所有请求先进入 match，再同时返回 MISS，覆盖 await 后的二次合并。
        await gate.promise;
        return hit;
      },
    };
    await withMockCaches(cache, async () => {
      async function check([range, offset, length]) {
        const res = await worker.fetch(
          new Request(url(pub), { headers: { Range: range } }),
          env,
          ctx,
        );
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Length"), String(length));
        assert.equal(
          res.headers.get("Content-Range"),
          `bytes ${offset}-${offset + length - 1}/${html.length}`,
        );
        assert.equal(await res.text(), html.slice(offset, offset + length));
        return res.headers.get("X-GameWars-Blob-Cache");
      }
      assert.deepEqual(
        await Promise.all(specs.map(check)),
        specs.map(() => "MISS"),
      );
      assert.equal(await drain(), 0);
      const cold = reads.slice();
      const hot = await Promise.all(specs.map(check));
      t.diagnostic(
        `Range R2 GET cold=${cold.length}, hot=${reads.length - cold.length}, total bytes=${reads.reduce((sum, n) => sum + n, 0)}`,
      );
      assert.deepEqual(cold, [pub.bytes.length]);
      assert.deepEqual(
        hot,
        specs.map(() => "HIT"),
      );
      assert.deepEqual(reads, cold);
      assert.equal(edge.stats().puts, 1);
    });
  } finally {
    gate.resolve();
    await f.dispose();
  }
});

test("首请求无需等待尾段，取消后同块等待者仍能读完", { timeout: 15000 }, async () => {
  const f = await fixture();
  const tail = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = "0123456789ABCDEF".repeat(4096);
    const pub = await seedPublishedWithHtml(f, { slug: "stream-blob", html });
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    const joined = Promise.withResolvers();
    let lookups = 0;
    let reads = 0;
    const cache = {
      ...edge.cache,
      async match() {
        lookups++;
      },
    };
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 2, joined.resolve),
      OBJECTS: {
        async get() {
          reads++;
          return {
            size: pub.bytes.length,
            body: new ReadableStream({
              async start(controller) {
                controller.enqueue(pub.bytes.slice(0, 128));
                await tail.promise;
                controller.enqueue(pub.bytes.slice(128));
                controller.close();
              },
            }),
          };
        },
      },
    };
    await withMockCaches(cache, async () => {
      const fetch = () => worker.fetch(new Request(url(pub)), env, ctx);
      const first = (await fetch()).body.getReader();
      assert.deepEqual((await first.read()).value, pub.bytes.slice(0, 128));
      const follower = worker.fetch(
        new Request(url(pub), { headers: { Range: "bytes=100-300" } }),
        env,
        ctx,
      );
      await joined.promise;
      const cancelled = first.cancel();
      tail.resolve();
      const result = await follower;
      assert.equal(result.status, 206);
      assert.equal(result.headers.get("Content-Range"), `bytes 100-300/${html.length}`);
      assert.equal(await result.text(), html.slice(100, 301));
      assert.equal(lookups, 1);
      await cancelled;
      assert.equal(await drain(), 0);
      assert.equal(reads, 1);
      assert.equal(edge.stats().puts, 1);
    });
  } finally {
    tail.resolve();
    await f.dispose();
  }
});

test("小块缺失不会缓存错误或阻止下一次回源", async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const pub = await seedPublishedWithHtml(f, { slug: "retry-blob", html: "retry" });
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    let reads = 0;
    const env = {
      ...f.env,
      OBJECTS: {
        async get(...args) {
          return ++reads === 1 ? null : f.bucket.get(...args);
        },
      },
    };
    await withMockCaches(edge.cache, async () => {
      const fetch = () => worker.fetch(new Request(url(pub)), env, ctx);
      assert.equal((await fetch()).status, 404);
      assert.equal(edge.stats().puts, 0);
      assert.equal(await (await fetch()).text(), "retry");
      assert.equal(await drain(), 0);
      assert.equal(reads, 2);
      assert.equal(edge.stats().puts, 1);
    });
  } finally {
    await f.dispose();
  }
});
