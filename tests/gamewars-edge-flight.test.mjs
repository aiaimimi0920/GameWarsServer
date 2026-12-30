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

const url = "https://gamewars.test/v1/games/feed?limit=20";

test("公开流等价查询只回源一次，严格区分卡片、筛选与原生格式", async (t) => {
  const f = await fixture({ identity: false });
  const { ctx, drain } = makeExecCtx();
  try {
    const game = await seedPublishedWithHtml(f, { slug: "same-page", html: "content" });
    const worker = await hostWorker();
    const edge = makeMemoryEdgeCache();
    const { db, stats } = wrapDb(f.db);
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "60" };
    const get = (query, init) =>
      worker.fetch(new Request(`https://gamewars.test/v1/games/feed${query}`, init), env, ctx);
    await withMockCaches(edge.cache, async () => {
      const groups = [
        ["", "?limit=10", "?after=&q=+", "?orientation=&limit=10"],
        ["?view=cards", "?view=cards&limit=10", "?limit=10&view=cards", "?view=cards&q="],
        [
          "?orientation=landscape&view=cards",
          "?view=cards&orientation=landscape",
          "?limit=10&view=cards&orientation=landscape",
          "?view=cards&orientation=landscape&limit=10",
        ],
      ];
      for (const [index, queries] of groups.entries()) {
        const batch = await Promise.all(queries.map((q) => get(q)));
        const etag = batch[0].headers.get("ETag");
        assert.ok(etag);
        const bodies = await Promise.all(batch.map((r) => r.text()));
        assert.equal(new Set(bodies).size, 1);
        const item = JSON.parse(bodies[0]).items[0];
        assert.equal(item.publicationId, game.pubId);
        assert.equal("files" in item, index === 0);
        assert.equal(await drain(), 0);
        const recheck = await get(queries[1], { headers: { "If-None-Match": etag } });
        assert.equal(recheck.status, 304);
        assert.equal(recheck.headers.get("X-Traffic-Cache"), "HIT");
      }
      const reads = stats.prepareSql.filter((sql) =>
        sql.includes("FROM game_publications p"),
      ).length;
      t.diagnostic(`12 URLs: ${reads} D1, ${edge.stats().puts} puts, ${edge.stats().size} keys`);
      assert.equal(reads, 3);
      assert.deepEqual(edge.stats(), { puts: 3, size: 3 });
      for (const query of [
        "?limit=10&limit=10",
        "?view=cards&extra=",
        "?view=cards&view=cards",
        "?limit=010",
        "?orientation=invalid",
        `?q=${"%20".repeat(2)}${"a".repeat(101)}`,
      ]) {
        assert.equal((await get(query)).status, 400);
      }
      assert.equal(edge.stats().puts, 3);
      for (const query of ["?q=unknown", "?orientation=portrait", `?after=${game.pubId}`]) {
        assert.deepEqual((await (await get(query)).json()).items, []);
      }
      const search = await get("?q=+Title%20same-page+&view=cards");
      assert.equal((await search.json()).items[0].publicationId, game.pubId);
      assert.equal(await drain(), 0);
      const equivalent = await get("?limit=10&view=cards&q=Title+same-page", { method: "HEAD" });
      assert.equal(equivalent.headers.get("X-Traffic-Cache"), "HIT");
      assert.equal(equivalent.headers.get("ETag"), search.headers.get("ETag"));
      assert.equal(equivalent.body, null);
      const literal = await get("?view=cards&q=Title+same-page%23suffix");
      assert.deepEqual((await literal.json()).items, []);
      const format = "X-GameWars-Manifest-Format";
      const init = { headers: { [format]: "tuples-v1" } };
      const legacy = await get("?orientation=landscape&limit=20", init);
      assert.equal(legacy.headers.get(format), null);
      assert.equal((await legacy.json()).items[0].files[0].path, "index.html");
      const native = await get("?limit=20&orientation=landscape", init);
      assert.equal(native.headers.get(format), "tuples-v1");
      assert.equal((await native.json()).items[0].files[0][0], "index.html");
    });
  } finally {
    await drain();
    await f.dispose();
  }
});

test("冷回源及写缓存期间的跟随者不再查边缘；后台刷新不阻塞旧页", { timeout: 15000 }, async (t) => {
  const f = await fixture({ identity: false });
  const release = Promise.withResolvers();
  const releasePut = Promise.withResolvers();
  const releaseRefresh = Promise.withResolvers();
  const { ctx, drain } = makeExecCtx();
  try {
    const game = await seedPublishedWithHtml(f, { slug: "join-miss", html: "content" });
    const worker = await hostWorker();
    const edge = makeMemoryEdgeCache();
    const entered = Promise.withResolvers();
    const writing = Promise.withResolvers();
    const refreshing = Promise.withResolvers();
    let reads = 0;
    let probes = 0;
    const { db } = wrapDb(f.db, (sql, run) => {
      if (!run) return sql.includes(" AS files_json");
      if (++reads === 1) {
        entered.resolve();
        return release.promise.then(run);
      }
      refreshing.resolve();
      return releaseRefresh.promise.then(run);
    });
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "60" };
    const get = (init) => worker.fetch(new Request(url, init), env, ctx);
    const cache = {
      ...edge.cache,
      match(key) {
        probes++;
        return edge.cache.match(key);
      },
      async put(key, response) {
        writing.resolve();
        await releasePut.promise;
        return edge.cache.put(key, response);
      },
    };
    await withMockCaches(cache, async () => {
      const first = get();
      await entered.promise;
      const followers = Array.from({ length: 30 }, () => get());
      const head = get({ method: "HEAD" });
      release.resolve();
      const original = await first;
      const body = await original.text();
      const etag = original.headers.get("ETag");
      assert.equal(JSON.parse(body).items[0].publicationId, game.pubId);
      assert.equal((await head).body, null);
      for (const response of await Promise.all(followers)) {
        assert.equal(response.headers.get("X-Traffic-Cache"), "MISS");
        assert.equal(await response.text(), body);
      }
      await writing.promise;
      const unchanged = await get({ headers: { "If-None-Match": etag } });
      assert.equal(unchanged.status, 304);
      assert.equal(unchanged.body, null);
      const delta = await get({
        headers: {
          "If-None-Match": '"previous"',
          "X-GameWars-Known-Manifests": `${game.pubId}:${game.verId}`,
        },
      });
      assert.equal(delta.headers.get("Cache-Control"), "private, no-store");
      assert.equal(delta.headers.get("X-GameWars-Feed-ETag"), etag);
      const expected = JSON.parse(body);
      delete expected.items[0].files;
      expected.items[0].filesUnchanged = true;
      assert.deepEqual(await delta.json(), expected);
      releasePut.resolve();
      assert.equal(await drain(), 0);
      assert.equal(reads, 1);
      assert.equal(edge.stats().puts, 1);
      const coldProbes = probes;
      t.diagnostic(`34 staggered reads: ${coldProbes} cache.match, ${reads} D1, 1 put`);
      const hot = await get();
      assert.equal(hot.headers.get("X-Traffic-Cache"), "HIT");
      assert.equal(await hot.text(), body);
      await f.db.prepare("UPDATE game_versions SET title='new'").run();
      edge.entries.get(url).headers.set("X-Edge-Fresh-Until", "1");
      const stale = await get();
      await refreshing.promise;
      assert.equal(await stale.text(), body);
      const other = await get();
      assert.equal(other.headers.get("X-Traffic-Cache"), "STALE");
      assert.equal(await other.text(), body);
      releaseRefresh.resolve();
      assert.equal(await drain(), 0);
      assert.equal((await (await get()).json()).items[0].title, "new");
      assert.equal(reads, 2);
      assert.equal(coldProbes, 1);
    });
  } finally {
    release.resolve();
    releasePut.resolve();
    releaseRefresh.resolve();
    await drain();
    await f.dispose();
  }
});
