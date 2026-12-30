import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import {
  afterPublicationChecks,
  makeExecCtx,
  seedPublishedWithHtml,
  withMockCaches,
} from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

function probe(worker, pub, env, ctx, headers, origin = "https://gamewars.test") {
  const url = `${origin}/v1/games/play/${pub.pubId}/index.html`;
  return worker.fetch(new Request(url, { method: "HEAD", headers }), env, ctx);
}

for (const hot of [false, true]) {
  test(`并发 HEAD 独立检查发布，仅共用一次${hot ? "热" : "冷"}探测`, {
    timeout: 15000,
  }, async (t) => {
    const f = await fixture();
    const gate = Promise.withResolvers();
    try {
      const worker = await hostWorker();
      const html = "<p>head flight</p>";
      const a = await seedPublishedWithHtml(f, { slug: "head-one", html });
      const b = await seedPublishedWithHtml(f, { slug: "head-two", html });
      const { ctx, drain } = makeExecCtx();
      const DB = afterPublicationChecks(f.db, 8, gate.resolve);
      let heads = 0;
      let matches = 0;
      let cancelled = 0;
      const OBJECTS = {
        async head(key) {
          heads++;
          return f.bucket.head(key);
        },
      };
      const cache = {
        async match(key) {
          matches++;
          assert.equal(key.headers.get("Range"), null);
          await gate.promise;
          if (!hot) return;
          const body = new ReadableStream({
            cancel() {
              cancelled++;
            },
          });
          return new Response(body, { headers: { "Content-Length": String(a.bytes.length) } });
        },
      };
      const env = { ...f.env, DB, OBJECTS };
      const origins = Array.from({ length: 8 }, (_, i) => `https://p${i}.gamewars.test`);
      const results = await withMockCaches(cache, () =>
        Promise.all(
          origins.map((origin, i) =>
            probe(worker, i % 2 ? a : b, env, ctx, i % 2 ? { Range: "bytes=2-5" } : {}, origin),
          ),
        ),
      );
      assert.equal(await drain(), 0);
      assert.equal(new Set(results).size, 8);
      for (const [i, res] of results.entries()) {
        assert.equal(res.status, 200);
        assert.ok(
          res.headers.get("Content-Security-Policy").includes(`frame-ancestors ${origins[i]}`),
        );
        assert.equal(res.body, null);
        assert.equal(res.headers.get("Content-Range"), null);
        assert.equal(res.headers.get("Content-Length"), String(a.bytes.length));
        assert.equal(res.headers.get("X-GameWars-Blob-Cache"), hot ? "HIT" : null);
      }
      t.diagnostic(
        `8 HEAD: D1=${DB.checks}, edge=${matches}, R2 HEAD=${heads}, cancel=${cancelled}`,
      );
      assert.deepEqual([DB.checks, matches, heads, cancelled], [8, 1, hot ? 0 : 1, hot ? 1 : 0]);
    } finally {
      gate.resolve();
      await f.dispose();
    }
  });
}

test("HEAD 在途缺块不跨桶，不绕过下架或条件协商，失败和成功后都重查", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  try {
    const worker = await hostWorker();
    const html = "shared head probe";
    const a = await seedPublishedWithHtml(f, { slug: "head-missing", html });
    const b = await seedPublishedWithHtml(f, { slug: "head-retry", html });
    const { ctx, drain } = makeExecCtx();
    let heads = 0;
    let cancelled = 0;
    const cache = {
      async match() {
        return new Response(
          new ReadableStream({
            cancel: () => {
              cancelled++;
            },
          }),
          {
            headers: { "Content-Length": "1" },
          },
        );
      },
    };
    const OBJECTS = {
      async head(key) {
        heads++;
        if (heads === 1) {
          started.resolve();
          await gate.promise;
          return null;
        }
        return f.bucket.head(key);
      },
    };
    const env = { ...f.env, OBJECTS };
    await withMockCaches(cache, async () => {
      const leader = probe(worker, a, env, ctx);
      await started.promise;
      const separate = await probe(worker, b, f.env, ctx);
      assert.equal(separate.status, 200);
      const conditional = await probe(worker, b, env, ctx, {
        Range: "bytes=1-",
        "If-None-Match": separate.headers.get("ETag"),
      });
      assert.equal(conditional.status, 304);
      await f.db
        .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
        .bind(a.pubId)
        .run();
      assert.equal((await probe(worker, a, env, ctx)).status, 410);
      const DB = afterPublicationChecks(f.db, 1, gate.resolve);
      const follower = probe(worker, b, { ...env, DB }, ctx);
      assert.equal((await leader).status, 404);
      assert.equal((await follower).status, 404);
      assert.equal(heads, 1);
      assert.equal(cancelled, 2);
      assert.equal((await probe(worker, b, env, ctx)).status, 200);
      assert.equal((await probe(worker, b, env, ctx)).status, 200);
      assert.equal(heads, 3);
      assert.equal(await drain(), 0);
    });
  } finally {
    gate.resolve();
    await f.dispose();
  }
});
