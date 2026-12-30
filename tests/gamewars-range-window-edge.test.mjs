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

test("大文件精确续窗与半窗在慢缓存查找前汇合，仍逐请求校验发布", {
  timeout: 15000,
}, async (t) => {
  const f = await fixture();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const finished = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const offset = 128 * 1024;
    const length = 64 * 1024;
    const html = Array.from({ length: 128 }, (_, i) =>
      String.fromCharCode(65 + (i % 26)).repeat(16384),
    ).join("");
    const pub = await seedPublishedWithHtml(f, { slug: "slow-edge-window", html });
    const { ctx, drain } = makeExecCtx();
    const reads = [];
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 3, release.resolve),
      OBJECTS: {
        async get(key, options) {
          reads.push(options?.range ?? null);
          started.resolve();
          await release.promise;
          return f.bucket.get(key, options);
        },
      },
    };
    let matches = 0;
    let puts = 0;
    const cache = {
      async match() {
        // 跟随者的 MISS 晚于首请求读完，此时再查在途表就需要重复回源。
        if (++matches > 1) await finished.promise;
      },
      async put(_, res) {
        puts++;
        await res.body.cancel();
      },
    };
    const read = async (start, len) => {
      const end = start + len - 1;
      const res = await worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, {
          headers: { Range: `bytes=${start}-${end}` },
        }),
        env,
        ctx,
      );
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("Content-Range"), `bytes ${start}-${end}/${html.length}`);
      assert.equal(res.headers.get("Content-Length"), String(len));
      assert.equal(res.headers.get("X-GameWars-Blob-Cache"), "MISS");
      assert.equal(await res.text(), html.slice(start, end + 1));
    };
    await withMockCaches(cache, async () => {
      const first = read(offset, length).finally(finished.resolve);
      await started.promise;
      await Promise.all([first, read(offset, length), read(offset + 16385, length / 2)]);
      assert.equal(await drain(), 0);
      t.diagnostic(
        `slow edge windows: checks=${env.DB.checks}, match=${matches}, R2 GET=${reads.length}, bytes=${reads.reduce((sum, r) => sum + (r?.length ?? html.length), 0)}`,
      );
      assert.equal(env.DB.checks, 3);
      assert.equal(matches, 1);
      assert.equal(puts, 0);
      assert.deepEqual(reads, [{ offset, length }]);
    });
  } finally {
    release.resolve();
    finished.resolve();
    await f.dispose();
  }
});

test("精确续窗失败时跟随者仍能命中途中完成的整块回填", { timeout: 15000 }, async () => {
  const f = await fixture();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = `${"A".repeat(147456)}${"B".repeat(376832)}`;
    const pub = await seedPublishedWithHtml(f, { slug: "seek-late-hit", html });
    const { ctx, drain } = makeExecCtx();
    const edge = makeMemoryEdgeCache();
    const reads = [];
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 3, release.resolve),
      OBJECTS: {
        async get(key, options) {
          reads.push(options?.range ?? null);
          if (!options) return f.bucket.get(key);
          started.resolve();
          await release.promise;
          return null;
        },
      },
    };
    const read = (headers) =>
      worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${pub.pubId}/index.html`, { headers }),
        env,
        ctx,
      );
    await withMockCaches(edge.cache, async () => {
      const first = read({ Range: "bytes=131072-196607" });
      await started.promise;
      assert.equal(await (await read()).text(), html);
      assert.equal(await drain(), 0);
      assert.equal(edge.stats().puts, 1);
      const [failed, hit] = await Promise.all([first, read({ Range: "bytes=131072-163839" })]);
      assert.equal(failed.status, 404);
      assert.equal(hit.status, 206);
      assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(hit.headers.get("Content-Range"), "bytes 131072-163839/524288");
      assert.equal(await hit.text(), html.slice(131072, 163840));
      assert.equal(env.DB.checks, 3);
      assert.deepEqual(reads, [{ offset: 131072, length: 65536 }, null]);
      assert.equal(await drain(), 0);
    });
  } finally {
    release.resolve();
    await f.dispose();
  }
});
