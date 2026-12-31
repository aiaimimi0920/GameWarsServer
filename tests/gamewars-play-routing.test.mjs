import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import {
  makeExecCtx,
  makeMemoryEdgeCache,
  seedPublishedWithHtml,
  withMockCaches,
  wrapDb,
} from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("播放按请求解析一次 URL、构造一次对外响应，仍逐次校验发布和隔离响应头", async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const pub = await seedPublishedWithHtml(f, { slug: "play-route", html: "abcdef" });
    const path = `/v1/games/play/${pub.pubId}/index.html`;
    const conditional = { "If-None-Match": `"${pub.sha.slice(0, 32)}"` };
    const cases = [
      [{}, 200, "abcdef"],
      [{ method: "HEAD" }, 200, ""],
      [{ headers: { Range: "bytes=1-3" } }, 206, "bcd"],
      [{ headers: conditional }, 304, ""],
    ];
    const requests = cases.map(([init], i) => new Request(`https://play${i}.test${path}`, init));
    const { db, stats } = wrapDb(f.db);
    const env = { ...f.env, DB: db };
    const NativeURL = globalThis.URL;
    const NativeResponse = globalThis.Response;
    const targets = new Set(requests.map((req) => req.url));
    let urls = 0;
    let responses = 0;
    let results;
    try {
      globalThis.URL = class extends NativeURL {
        constructor(...args) {
          super(...args);
          if (targets.has(this.href)) urls++;
        }
      };
      globalThis.Response = class extends NativeResponse {
        constructor(...args) {
          super(...args);
          if (this.headers.has("X-GameWars-Content-Sha256")) responses++;
        }
      };
      results = await Promise.all(requests.map((req) => worker.fetch(req, env)));
    } finally {
      globalThis.URL = NativeURL;
      globalThis.Response = NativeResponse;
    }
    const ids = new Set();
    for (const [i, res] of results.entries()) {
      assert.equal(res.status, cases[i][1]);
      assert.equal(await res.text(), cases[i][2]);
      assert.ok(
        res.headers
          .get("Content-Security-Policy")
          .includes(`frame-ancestors https://play${i}.test`),
      );
      const id = res.headers.get("X-Request-ID");
      assert.ok(id);
      ids.add(id);
    }
    assert.equal(ids.size, cases.length);
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    await withMockCaches(edge.cache, async () => {
      const miss = await worker.fetch(requests[0], env, ctx);
      assert.equal(await miss.text(), "abcdef");
      assert.equal(await drain(), 0);
      assert.equal(edge.entries.size, 1);
      const hit = await worker.fetch(new Request(requests[1].url), env, ctx);
      assert.equal(hit.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(await hit.text(), "abcdef");
      assert.notEqual(hit.headers.get("X-Request-ID"), miss.headers.get("X-Request-ID"));
      const csp = hit.headers.get("Content-Security-Policy");
      assert.ok(csp.includes("frame-ancestors https://play1.test"));
      assert.ok(!csp.includes("play0.test"));
      const stored = edge.entries.values().next().value;
      assert.ok(!stored.headers.has("X-Request-ID"));
      assert.ok(!stored.headers.has("Content-Security-Policy"));
      await f.db
        .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
        .bind(pub.pubId)
        .run();
      assert.equal((await worker.fetch(requests[3], env, ctx)).status, 410);
    });
    const limited = await worker.fetch(requests[0], {
      ...env,
      RATE_LIMIT_PUBLIC: { limit: async () => ({ success: false }) },
    });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("Retry-After"), "10");
    const long = await worker.fetch(new Request(`${requests[0].url}?${"a".repeat(2048)}`), env);
    assert.equal(long.status, 414);
    assert.ok(long.headers.get("X-Request-ID"));
    assert.equal(
      stats.prepareSql.filter((sql) => sql.includes("FROM game_publications p")).length,
      7,
    );
    t.diagnostic(`4 play requests: URL=${urls}, Response=${responses}`);
    assert.deepEqual([urls, responses], [cases.length, cases.length]);
  } finally {
    await f.dispose();
  }
});
