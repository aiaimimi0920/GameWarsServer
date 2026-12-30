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

function load(worker, pub, env, ctx, range) {
  const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
  return worker.fetch(new Request(url, { headers: range ? { Range: range } : {} }), env, ctx);
}

test("慢写整块副本仅占空闲名额，双槽新读优先且不会被挤出", { timeout: 30000 }, async () => {
  const f = await fixture();
  const finish = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const { ctx, drain } = makeExecCtx();
    const pubs = await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        seedPublishedWithHtml(f, { slug: `held-${i}`, html: String(i).repeat(524288) }),
      ),
    );
    const held = `game-blobs/${pubs[0].sha}`;
    const reads = new Map();
    const OBJECTS = {
      async get(key) {
        reads.set(key, (reads.get(key) ?? 0) + 1);
        if (key === held) {
          started.resolve();
          await release.promise;
        } else {
          await gate.promise;
        }
        return f.bucket.get(key);
      },
    };
    const cache = {
      async match() {},
      async put(_req, res) {
        await res.arrayBuffer();
        ready.resolve();
        await finish.promise;
      },
    };
    await withMockCaches(cache, async () => {
      const env = { ...f.env, OBJECTS, DB: afterPublicationChecks(f.db, 2, release.resolve) };
      const read = async (pub, target = env) => {
        const res = await load(worker, pub, target, ctx);
        assert.equal(res.status, 200);
        assert.deepEqual(new Uint8Array(await res.arrayBuffer()), pub.bytes);
      };
      const first = read(pubs[0]);
      await started.promise;
      await Promise.all([first, read(pubs[0])]);
      await ready.promise;
      await read(pubs[0]);
      assert.equal(reads.get(held), 1);
      const checked = Promise.withResolvers();
      const busy = { ...env, DB: afterPublicationChecks(f.db, 16, checked.resolve) };
      const group = pubs.slice(1).flatMap((pub) => [read(pub, busy), read(pub, busy)]);
      await checked.promise;
      // 8 个双槽读占满 4 MiB，先前写缓存的副本必须让位，回读须重新访问 R2。
      await read(pubs[0]);
      gate.resolve();
      await Promise.all(group);
      finish.resolve();
      assert.equal(await drain(), 0);
      assert.deepEqual(
        pubs.map((p) => reads.get(`game-blobs/${p.sha}`)),
        [2, 1, 1, 1, 1, 1, 1, 1, 1],
      );
    });
  } finally {
    finish.resolve();
    gate.resolve();
    release.resolve();
    await f.dispose();
  }
});

for (const [kind, size, firstRange] of [
  ["whole", 512 * 1024, undefined],
  ["prefix", 256 * 1024, "bytes=0-65535"],
  ["probe", 128 * 1024, "bytes=0-1"],
]) {
  test(`${kind} 整块校验后，慢写缓存期间的跨发布 GET 和子窗不再回源`, {
    timeout: 20000,
  }, async (t) => {
    const f = await fixture();
    const opening = Promise.withResolvers();
    const releaseHeaders = Promise.withResolvers();
    const putting = Promise.withResolvers();
    const finish = Promise.withResolvers();
    try {
      const worker = await hostWorker();
      const html = `AB${"0123456789abcdef".repeat(size / 16).slice(4)}YZ`;
      const a = await seedPublishedWithHtml(f, { slug: `put-a-${kind}`, html });
      const b = await seedPublishedWithHtml(f, { slug: `put-b-${kind}`, html });
      const { ctx, drain } = makeExecCtx();
      const edge = makeMemoryEdgeCache();
      const reads = [];
      let matches = 0;
      const cache = {
        async match(req) {
          matches++;
          return edge.cache.match(req);
        },
        async put(req, res) {
          putting.resolve();
          await finish.promise;
          return edge.cache.put(req, res);
        },
      };
      const env = {
        ...f.env,
        DB: afterPublicationChecks(f.db, 2, releaseHeaders.resolve),
        OBJECTS: {
          async get(key, opts) {
            reads.push(opts?.range?.length ?? size);
            if (!opts?.range) {
              opening.resolve();
              await releaseHeaders.promise;
            }
            return f.bucket.get(key, opts);
          },
        },
      };
      await withFixedLengthStreamShim(() =>
        withMockCaches(cache, async () => {
          const first = load(worker, a, env, ctx, firstRange);
          await opening.promise;
          const follower = load(worker, b, env, ctx);
          const leader = await first;
          assert.equal(leader.status, firstRange ? 206 : 200);
          assert.ok(
            (await leader.text()) ===
              html.slice(0, kind === "probe" ? 2 : firstRange ? 65536 : size),
          );
          assert.ok((await (await follower).text()) === html);
          await putting.promise;
          const before = { matches, reads: reads.length };
          const sources = [];
          for (const [range, start, end] of [
            [undefined, 0, size],
            ["bytes=0-", 0, size],
            ["bytes=-2", size - 2, size],
            ["bytes=31-44", 31, 45],
            ["bytes=0-32767", 0, 32768],
            [undefined, 0, size],
          ]) {
            const res = await load(worker, range ? a : b, env, ctx, range);
            assert.equal(res.status, range ? 206 : 200);
            assert.equal(
              res.headers.get("Content-Range"),
              range ? `bytes ${start}-${end - 1}/${size}` : null,
            );
            assert.equal(res.headers.get("Content-Length"), String(end - start));
            sources.push(res.headers.get("X-GameWars-Blob-Cache"));
            assert.ok((await res.text()) === html.slice(start, end));
          }
          t.diagnostic(
            `${kind} 8 GET: D1=${env.DB.checks}, edge=${matches}, R2=${reads.length}, bytes=${reads.reduce((a, b) => a + b, 0)}`,
          );
          assert.equal(env.DB.checks, 8);
          assert.deepEqual({ matches, reads: reads.length }, before);
          assert.deepEqual(sources, Array(6).fill("MISS"));
          assert.deepEqual(reads, kind === "probe" ? [2, size] : [size]);
          const other = { ...env, OBJECTS: { get: async () => null } };
          assert.equal((await load(worker, b, other, ctx)).status, 404);
          await f.db
            .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
            .bind(a.pubId)
            .run();
          assert.equal((await load(worker, a, env, ctx)).status, 410);
          finish.resolve();
          assert.equal(await drain(), 0);
          assert.equal(edge.stats().puts, 1);
          const hit = await load(worker, b, env, ctx);
          assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
          assert.ok((await hit.text()) === html);
        }),
      );
    } finally {
      releaseHeaders.resolve();
      finish.resolve();
      await f.dispose();
    }
  });
}

test("查缓存期间整读已完成则复用副本，写入失败后释放并可重新回源", { timeout: 15000 }, async () => {
  const f = await fixture();
  const lookup = Promise.withResolvers();
  const opening = Promise.withResolvers();
  const release = Promise.withResolvers();
  const putting = Promise.withResolvers();
  const finish = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = "retry-after-put-".repeat(8192);
    const pub = await seedPublishedWithHtml(f, { slug: "whole-put-retry", html });
    const { ctx, drain } = makeExecCtx();
    let reads = 0;
    let puts = 0;
    const env = {
      ...f.env,
      DB: afterPublicationChecks(f.db, 3, release.resolve),
      OBJECTS: {
        async get(key, opts) {
          reads++;
          opening.resolve();
          await release.promise;
          return f.bucket.get(key, opts);
        },
      },
    };
    const cache = {
      async match(req) {
        if (req.headers.has("Range")) {
          lookup.resolve();
          await putting.promise;
        }
      },
      async put(_req, res) {
        puts++;
        await res.arrayBuffer();
        putting.resolve();
        await finish.promise;
        throw new Error("CACHE_PUT_FAILED");
      },
    };
    await withMockCaches(cache, async () => {
      const late = load(worker, pub, env, ctx, "bytes=2-7");
      await lookup.promise;
      const first = load(worker, pub, env, ctx);
      await opening.promise;
      const second = load(worker, pub, env, ctx);
      assert.ok((await (await first).text()) === html);
      assert.ok((await (await second).text()) === html);
      assert.equal(await (await late).text(), html.slice(2, 8));
      assert.equal(reads, 1);
      finish.resolve();
      assert.equal(await drain(), 0);
      assert.ok((await (await load(worker, pub, env, ctx)).text()) === html);
      assert.equal(await drain(), 0);
      assert.deepEqual([reads, puts], [2, 2]);
    });
  } finally {
    release.resolve();
    finish.resolve();
    await f.dispose();
  }
});
