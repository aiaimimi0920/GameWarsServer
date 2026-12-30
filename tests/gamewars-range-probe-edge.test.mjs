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

for (const length of [4096, 16384]) {
  test(`已回填的 ${length} B 尾段子窗不继承跨界读取的回源失败`, { timeout: 15000 }, () =>
    checkTailHit(length),
  );
}

async function checkTailHit(length) {
  const f = await fixture();
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const size = 2 * 1024 * 1024;
    const start = size - 128 * 1024;
    const html = `${"a".repeat(start)}${"b".repeat(size - start)}`;
    const pub = await seedPublishedWithHtml(f, { slug: "cross-tail-probe", html });
    const { ctx, drain } = makeExecCtx();
    const edge = makeMemoryEdgeCache();
    const reads = [];
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 3, gate.resolve),
      OBJECTS: {
        async get(key, options) {
          reads.push(options.range);
          if (reads.length === 1) return f.bucket.get(key, options);
          started.resolve();
          await gate.promise;
          return null;
        },
      },
    };
    const read = (lo, hi) =>
      worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: `bytes=${lo}-${hi}` },
        }),
        env,
        ctx,
      );
    await withFixedLengthStreamShim(() =>
      withMockCaches(edge.cache, async () => {
        assert.equal(await (await read(start, size - 1)).text(), html.slice(start));
        assert.equal(await drain(), 0);
        assert.equal(edge.stats().puts, 1);
        const end = start + length - 1;
        const crossing = read(start - length, end);
        await started.promise;
        const [failed, hit] = await Promise.all([crossing, read(start, end)]);
        assert.equal(failed.status, 404);
        assert.equal(hit.status, 206);
        assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
        assert.equal(hit.headers.get("Content-Range"), `bytes ${start}-${end}/${size}`);
        assert.equal(await hit.text(), html.slice(start, end + 1));
        assert.equal(env.DB.checks, 3);
        assert.equal(reads.length, 2);
        assert.equal(await drain(), 0);
      }),
    );
  } finally {
    gate.resolve();
    await f.dispose();
  }
}

test("大块短探测在慢缓存查找前加入同桶在途窗口", { timeout: 15000 }, async (t) => {
  const f = await fixture();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const finished = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `${"A".repeat(1024)}${"B".repeat(4095)}Z${"C".repeat(512 * 1024 - 5120)}`;
    const pub = await seedPublishedWithHtml(f, { slug: "slow-edge-probe", html });
    const { ctx, drain } = makeExecCtx();
    const reads = [];
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 2, release.resolve),
      OBJECTS: {
        async get(key, options) {
          reads.push(options.range);
          started.resolve();
          await release.promise;
          return f.bucket.get(key, options);
        },
      },
    };
    let matches = 0;
    const cache = {
      async match() {
        // 第二次查缓存比首个 R2 请求慢，返回 MISS 时原窗口已释放。
        if (++matches > 1) await finished.promise;
      },
    };
    const read = async (start, end) => {
      const res = await worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: `bytes=${start}-${end}` },
        }),
        env,
        ctx,
      );
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${html.length}`);
      assert.equal(res.headers.get("Content-Length"), String(end - start + 1));
      assert.equal(res.headers.get("X-GameWars-Blob-Cache"), "MISS");
      assert.equal(await res.text(), html.slice(start, end + 1));
    };
    await withMockCaches(cache, async () => {
      const first = read(0, 8191).finally(finished.resolve);
      await started.promise;
      await Promise.all([first, read(1024, 5119)]);
      assert.equal(await drain(), 0);
      t.diagnostic(
        `slow edge probes: checks=${env.DB.checks}, match=${matches}, R2 GET=${reads.length}, bytes=${reads.reduce((sum, r) => sum + r.length, 0)}`,
      );
      assert.equal(env.DB.checks, 2);
      assert.equal(matches, 1);
      assert.deepEqual(reads, [{ offset: 0, length: 8192 }]);
    });
  } finally {
    release.resolve();
    finished.resolve();
    await f.dispose();
  }
});
