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

test("跳读首窗和并发子窗先交付，不等待慢尾段回填", { timeout: 20000 }, async () => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const size = 2 << 20;
    const start = 3 << 19;
    const length = 131072;
    const html =
      "x".repeat(start) +
      "a".repeat(length / 2) +
      "b".repeat(length / 2) +
      "z".repeat(size - start - length);
    const pub = await seedPublishedWithHtml(f, { slug: "slow-seek", html });
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    const reads = [];
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 3, gate.resolve),
      OBJECTS: {
        async get(key, opts) {
          assert.equal(key, `game-blobs/${pub.sha}`);
          reads.push(opts.range);
          started.resolve();
          await gate.promise;
          const body = new ReadableStream({
            async start(controller) {
              const bytes = new TextEncoder().encode(html.slice(start));
              controller.enqueue(bytes.subarray(0, length));
              await release.promise;
              controller.enqueue(bytes.subarray(length));
              controller.close();
            },
          });
          return { size, range: opts.range, body };
        },
      },
    };
    const read = async (offset, count) => {
      const end = offset + count - 1;
      const res = await worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: `bytes=${offset}-${end}` },
        }),
        env,
        ctx,
      );
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("Content-Range"), `bytes ${offset}-${end}/${size}`);
      assert.equal(res.headers.get("Content-Length"), String(count));
      assert.ok((await res.text()) === html.slice(offset, end + 1));
      return res.headers.get("X-GameWars-Blob-Cache");
    };
    await withFixedLengthStreamShim(() =>
      withMockCaches(edge.cache, async () => {
        const leader = read(start, length);
        await started.promise;
        const results = await Promise.all([
          leader,
          read(start, length),
          read(start + length / 2, length / 2),
        ]);
        assert.deepEqual(results, ["MISS", "MISS", "MISS"]);
        assert.equal(env.DB.checks, 3);
        assert.equal(edge.entries.size, 0);
        release.resolve();
        assert.equal(await drain(), 0);
        assert.equal(await read(start + length, length), "HIT");
        assert.deepEqual(reads, [{ offset: start, length: size - start }]);
      }),
    );
  } finally {
    gate.resolve();
    release.resolve();
    await f.dispose();
  }
});

test("大跳读跨分片截流，前台交付不等待尾段，剩余字节仍可重播", { timeout: 20000 }, async () => {
  const f = await fixture();
  const release = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const size = 2 << 20;
    const offset = 1 << 20;
    const length = 384 * 1024 + 17;
    const html = "x".repeat(offset) + "a".repeat(length) + "b".repeat(size - offset - length);
    const pub = await seedPublishedWithHtml(f, { slug: "wide-seek", html });
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    const reads = [];
    const env = {
      ...f.env,
      OBJECTS: {
        async get(key, { range }) {
          assert.equal(key, `game-blobs/${pub.sha}`);
          reads.push(range);
          const bytes = new TextEncoder().encode(
            html.slice(range.offset, range.offset + range.length),
          );
          const body = new ReadableStream({
            async start(controller) {
              controller.enqueue(bytes.subarray(0, 256 * 1024));
              controller.enqueue(bytes.subarray(256 * 1024, length + 1));
              await release.promise;
              if (bytes.length > length + 1) controller.enqueue(bytes.subarray(length + 1));
              controller.close();
            },
          });
          return { size, range, body };
        },
      },
    };
    const read = (start, end) =>
      worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: `bytes=${start}-${end}` },
        }),
        env,
        ctx,
      );
    await withFixedLengthStreamShim(() =>
      withMockCaches(edge.cache, async () => {
        const res = await read(offset, offset + length - 1);
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Length"), String(length));
        assert.ok((await res.text()) === "a".repeat(length));
        assert.equal(edge.entries.size, 0);
        release.resolve();
        assert.equal(await drain(), 0);
        const replay = await read(offset + length - 1, size - 1);
        assert.equal(replay.headers.get("X-GameWars-Blob-Cache"), "HIT");
        assert.ok((await replay.text()) === html.slice(offset + length - 1));
        assert.deepEqual(reads, [{ offset, length: size - offset }]);
      }),
    );
  } finally {
    release.resolve();
    await f.dispose();
  }
});

test("慢缓存查询不能让并发首窗错过同一次回源", { timeout: 20000 }, async (t) => {
  const f = await fixture();
  const release = Promise.withResolvers();
  const gate = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `A${"b".repeat(262142)}C${"d".repeat(262144)}`;
    const pub = await seedPublishedWithHtml(f, { slug: "late-prefix", html });
    const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    const started = Promise.withResolvers();
    let matches = 0;
    let reads = 0;
    let done = false;
    const cache = {
      ...edge.cache,
      async match(req) {
        if (done) return edge.cache.match(req);
        // 后到的查询在回填前发出，但直到首窗交付、回填完成才返回 MISS。
        if (++matches > 1) await release.promise;
      },
    };
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 8, gate.resolve),
      OBJECTS: {
        async get(key, opts) {
          assert.equal(key, `game-blobs/${pub.sha}`);
          assert.equal(opts?.range, undefined);
          reads++;
          started.resolve();
          await gate.promise;
          return f.bucket.get(key, opts);
        },
      },
    };
    const read = async () => {
      const res = await worker.fetch(
        new Request(url, { headers: { Range: "bytes=0-262143" } }),
        env,
        ctx,
      );
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("Content-Range"), "bytes 0-262143/524288");
      assert.equal(res.headers.get("Content-Length"), "262144");
      assert.ok((await res.text()) === html.slice(0, 262144));
      return res.headers.get("X-GameWars-Blob-Cache");
    };
    await withFixedLengthStreamShim(() =>
      withMockCaches(cache, async () => {
        const leader = read();
        await started.promise;
        const followers = Array.from({ length: 7 }, read);
        try {
          assert.equal(await leader, "MISS");
          assert.equal(await drain(), 0);
        } finally {
          release.resolve();
        }
        assert.deepEqual(await Promise.all(followers), Array(7).fill("MISS"));
        assert.equal(await drain(), 0);
        assert.equal(env.DB.checks, 8);
        done = true;
        assert.equal(await read(), "HIT");
        const puts = edge.stats().puts;
        t.diagnostic(`8 late prefixes: match=${matches} R2 GET=${reads} puts=${puts}`);
        assert.deepEqual([matches, reads, puts], [1, 1, 1]);
      }),
    );
  } finally {
    gate.resolve();
    release.resolve();
    await f.dispose();
  }
});

test("短探测可以复用在途首窗或续窗，但不等待超过两倍的流", { timeout: 30000 }, async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const html = Array.from({ length: 2048 }, (_, i) =>
      i.toString(16).padStart(4, "0").repeat(256),
    ).join("");
    const pub = await seedPublishedWithHtml(f, { slug: "mixed-range", html });
    const medium = await seedPublishedWithHtml(f, {
      slug: "medium-mixed",
      html: html.slice(0, 131072),
    });
    const results = [];
    for (const [offset, asset] of [
      [0, pub],
      [131072, pub],
      [0, medium],
      [2, medium],
    ]) {
      const url = `https://gamewars.test/v1/games/play/${asset.pubId}/index.html`;
      const size = asset.bytes.byteLength;
      const gate = Promise.withResolvers();
      const started = Promise.withResolvers();
      const { ctx, drain } = makeExecCtx();
      const reads = [];
      const edge = makeMemoryEdgeCache();
      const delivered = Promise.withResolvers();
      const shortRange = `bytes=${offset + 3}-${offset + 3 + 8191 - 1}`;
      let misses = 0;
      const cache = {
        ...edge.cache,
        async match(request) {
          // 模拟慢 MISS：等到 16 KiB 窗口交付后才返回，此时再合并已经太晚。
          if (++misses > 1 && request.headers.get("Range") !== shortRange) await delivered.promise;
        },
      };
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 9, gate.resolve),
        OBJECTS: {
          async get(key, opts) {
            reads.push(opts?.range ?? null);
            started.resolve();
            await gate.promise;
            return f.bucket.get(key, opts);
          },
        },
      };
      const read = async (delta, length) => {
        const start = offset + delta;
        const end = start + length - 1;
        const res = await worker.fetch(
          new Request(url, {
            headers: { Range: `bytes=${start}-${end}` },
          }),
          env,
          ctx,
        );
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("Content-Length"), String(length));
        assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${size}`);
        assert.equal(await res.text(), html.slice(start, end + 1));
      };
      try {
        await withFixedLengthStreamShim(() =>
          withMockCaches(cache, async () => {
            const leader = read(0, 16384).finally(delivered.resolve);
            await started.promise;
            const probes = [0, 1, 257, 1025, 3001, 4097, 8192].map((delta) => read(delta, 8192));
            await Promise.all([leader, ...probes, read(3, 8191)]);
            assert.equal(env.DB.checks, 9);
            assert.equal(await drain(), 0);
            assert.equal(edge.stats().puts, offset <= 2 ? 1 : 0);
          }),
        );
      } finally {
        gate.resolve();
      }
      t.diagnostic(
        `9 mixed size=${size} offset=${offset}: match=${misses}, R2 GET=${reads.length}, requested bytes=${reads.reduce((sum, r) => sum + (r?.length ?? size), 0)}`,
      );
      results.push(reads);
      assert.equal(misses, 2);
    }
    assert.deepEqual(results, [
      [null, { offset: 3, length: 8191 }],
      [
        { offset: 131072, length: 16384 },
        { offset: 131075, length: 8191 },
      ],
      [null, { offset: 3, length: 8191 }],
      [null, { offset: 5, length: 8191 }],
    ]);
  } finally {
    await f.dispose();
  }
});

// 大于 256 KiB 的首窗即便覆盖且不超过两倍，也不能为跟随者缓冲正文。
for (const [length, short] of [
  [262144, 65536],
  [393216, 262144],
]) {
  test(`${length} B 首窗回填期间，相同短首窗合并且不等整块`, { timeout: 20000 }, (t) =>
    checkBusyPrefix(t, length, short, false),
  );
  test(
    `${length} B 首窗未返回时，零偏移精确窗口和半窗不因慢 MISS 重复回源`,
    { timeout: 20000 },
    (t) => checkBusyPrefix(t, length, short, true),
  );
}

async function checkBusyPrefix(t, prefixLength, followerLength, slow) {
  const f = await fixture();
  const whole = Promise.withResolvers();
  const exact = Promise.withResolvers();
  const exactStarted = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const { ctx, drain } = makeExecCtx();
  try {
    const worker = await hostWorker();
    const html = Array.from({ length: 512 }, (_, i) =>
      i.toString(16).padStart(4, "0").repeat(256),
    ).join("");
    const pub = await seedPublishedWithHtml(f, { slug: "busy-prefix", html });
    const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
    const edge = makeMemoryEdgeCache();
    const started = Promise.withResolvers();
    const reads = [];
    // 错误地等待大首窗时也能释放两个闸门，不让未完成的请求拖住夹具。
    t.signal.addEventListener("abort", () => {
      started.resolve();
      exact.resolve();
      exactStarted.resolve();
      delivered.resolve();
      whole.resolve();
    });
    let misses = 0;
    const cache = {
      ...edge.cache,
      async match() {
        // 查询开始时仍是 MISS，但后到请求的查询会迟至短首窗交付之后才返回。
        if (++misses > 2 && slow) await delivered.promise;
      },
    };
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 8, exact.resolve),
      OBJECTS: {
        async get(key, opts) {
          reads.push(opts?.range ?? null);
          started.resolve();
          if (opts?.range) exactStarted.resolve();
          await (opts?.range ? exact : whole).promise;
          return f.bucket.get(key, opts);
        },
      },
    };
    const read = async (length) => {
      const req = new Request(url, { headers: { Range: `bytes=0-${length - 1}` } });
      const res = await worker.fetch(req, env, ctx);
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("X-GameWars-Blob-Cache"), "MISS");
      assert.equal(res.headers.get("Content-Length"), String(length));
      assert.equal(res.headers.get("Content-Range"), `bytes 0-${length - 1}/${html.length}`);
      assert.equal(await res.text(), html.slice(0, length));
    };
    await withFixedLengthStreamShim(() =>
      withMockCaches(cache, async () => {
        const leader = read(prefixLength);
        try {
          await started.promise;
          const first = read(followerLength).finally(delivered.resolve);
          await exactStarted.promise;
          const followers = Array.from({ length: 6 }, (_, i) =>
            read(slow && i % 2 ? followerLength / 2 : followerLength),
          );
          await Promise.all([first, ...followers]);
          assert.equal(env.DB.checks, 8);
          assert.equal(edge.stats().puts, 0);
        } finally {
          whole.resolve();
          exact.resolve();
          await leader;
        }
        assert.equal(await drain(), 0);
        assert.equal(edge.stats().puts, 1);
      }),
    );
    const bytes = reads.reduce((n, range) => n + (range?.length ?? html.length), 0);
    t.diagnostic(
      `8 busy prefix ${prefixLength} slow=${slow}: checks=${env.DB.checks}, match=${misses}, R2 GET=${reads.length}, requested bytes=${bytes}`,
    );
    assert.deepEqual(reads, [null, { offset: 0, length: followerLength }]);
    assert.equal(misses, 2);
  } finally {
    whole.resolve();
    exact.resolve();
    await f.dispose();
  }
}
