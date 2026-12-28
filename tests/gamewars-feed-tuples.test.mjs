import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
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

const base = "https://gamewars.test/v1/games/feed";
const url = `${base}?limit=20`;
const format = "X-GameWars-Manifest-Format";
const compact = { [format]: "tuples-v1" };
const tagOf = (body) => `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;

function asTuples(page) {
  for (const item of page.items) {
    item.files = item.files.map(({ path, sha256, size }) => [path, sha256, size]);
  }
  return page;
}

test("紧凑首屏冷查与两种格式切换：清单不重查，详情、卡片和播放仍按原契约", async () => {
  const f = await fixture();
  try {
    const a = await seedPublishedWithHtml(f, { slug: "tuple-a", html: "aaaa" });
    const b = await seedPublishedWithHtml(f, { slug: "tuple-b", html: "bbbb" });
    await seedPublishedWithHtml(f, { slug: "tuple-small", html: "c" });
    for (const game of [a, b]) {
      await f.db.batch([
        f.db
          .prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<511)
            INSERT INTO game_version_files (version_id, path, sha256, size, content_type)
            SELECT ?, 'assets/'||n||'.bin', ?, 4, 'application/octet-stream' FROM seq`)
          .bind(game.verId, game.sha),
        f.db
          .prepare("UPDATE game_versions SET file_count=512,total_bytes=2048 WHERE id=?")
          .bind(game.verId),
      ]);
    }
    const worker = await hostWorker();
    const reused = [];
    const { db, stats } = wrapDb(f.db, (sql, run) => {
      if (!run) return sql.includes(" AS files_json");
      return run().then((page) => {
        reused.push(page.results.filter((row) => row.files_json === null).length);
        return page;
      });
    });
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const get = (target, headers = {}) => worker.fetch(new Request(target, { headers }), env);
    const legacy = await (await get(`${base}?limit=19`)).text();
    const expected = JSON.stringify(asTuples(JSON.parse(legacy)));
    const first = await get(url, compact);
    assert.equal(first.headers.get(format), "tuples-v1");
    assert.equal(first.headers.get("etag"), tagOf(expected));
    assert.ok((await first.text()) === expected);
    assert.equal(Buffer.byteLength(legacy) - Buffer.byteLength(expected), 23 * 1025);
    assert.deepEqual(reused, [0, 0]);

    const play = await get(`https://gamewars.test/v1/games/play/${a.pubId}/assets/1.bin`, {
      "If-None-Match": `"${a.sha.slice(0, 32)}"`,
    });
    assert.equal(play.status, 304);
    assert.ok(!stats.prepareSql.at(-1).includes("game_version_files"));
    const detail = await (await get(`${base}/${a.pubId}`, compact)).json();
    assert.deepEqual(detail.files[0], { path: "assets/1.bin", sha256: a.sha, size: 4 });
    const cards = await get(`${url}&view=cards`, compact);
    assert.equal(cards.headers.get(format), null);
    assert.ok((await cards.json()).items.every((item) => !("files" in item)));
    for (const query of ["?limit=10", "?limit=20&q=tuple", "?limit=20&after="]) {
      const res = await get(base + query, compact);
      assert.equal(res.headers.get(format), null);
      assert.ok((await res.text()) === legacy);
    }
    for (const headers of [compact, {}, compact, { [format]: "tuples-v2" }, compact]) {
      const want = headers === compact ? expected : legacy;
      const res = await get(url, headers);
      assert.equal(res.headers.get("etag"), tagOf(want));
      assert.ok((await res.text()) === want);
    }
    assert.ok(reused.slice(2).every((n) => n === 2));
    // 只有一份正文常驻，另一种格式仅保留同一页已算过的标签。交替 304 不应重算正文摘要。
    const digest = crypto.subtle.digest;
    let rehashed = 0;
    try {
      crypto.subtle.digest = function (algorithm, data) {
        if (data.byteLength > 50000) rehashed++;
        return digest.call(this, algorithm, data);
      };
      for (const headers of [{}, compact, {}, compact]) {
        const tag = tagOf(headers === compact ? expected : legacy);
        const res = await get(url, { ...headers, "If-None-Match": `W/${tag}` });
        assert.equal(res.status, 304);
        assert.equal(res.headers.get("etag"), tag);
      }
      assert.equal(rehashed, 0);
    } finally {
      crypto.subtle.digest = digest;
    }
    await f.db.prepare("UPDATE game_versions SET title='新标题' WHERE id=?").bind(b.verId).run();
    const changed = await get(url, { "If-None-Match": tagOf(legacy) });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get("etag"), tagOf(legacy));
    const updated = asTuples(await changed.json());
    const delta = await get(url, {
      ...compact,
      "If-None-Match": tagOf(expected),
      "X-GameWars-Known-Manifests": `${a.pubId}:${a.verId}`,
    });
    const fresh = await (await get(url, compact)).text();
    assert.equal(delta.headers.get("X-GameWars-Feed-ETag"), tagOf(fresh));
    assert.equal(delta.headers.get("Cache-Control"), "private, no-store");
    const page = JSON.parse(fresh);
    assert.deepEqual(page, updated);
    assert.equal(page.items.find((item) => item.publicationId === b.pubId).title, "新标题");
    const known = page.items.find((item) => item.publicationId === a.pubId);
    delete known.files;
    known.filesUnchanged = true;
    assert.deepEqual(await delta.json(), page);
  } finally {
    await f.dispose();
  }
});

test("协商只分两种完整页单飞和缓存；两种格式、四个原生 URL 与下架中的回源一并失效", async () => {
  const f = await fixture();
  try {
    const game = await seedPublishedWithHtml(f, { slug: "tuple-edge", html: "abc" });
    const worker = await hostWorker();
    const edge = makeMemoryEdgeCache();
    await withMockCaches(edge.cache, async () => {
      const { ctx, drain } = makeExecCtx();
      const gate = Promise.withResolvers();
      const entered = Promise.withResolvers();
      let block = false;
      const { db, stats } = wrapDb(f.db, (sql, run) => {
        if (!run) return block && sql.includes(" AS files_json");
        return run().then(async (page) => {
          entered.resolve();
          await gate.promise;
          return page;
        });
      });
      const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "60" };
      const get = (headers, suffix = "", method = "GET") =>
        worker.fetch(new Request(url + suffix, { headers, method }), env, ctx);
      const calls = await Promise.all([
        get({}),
        get(compact),
        get(compact),
        get({ [format]: "tuples-v1, other" }),
      ]);
      assert.equal(await drain(), 0);
      assert.equal(stats.prepareSql.filter((sql) => sql.includes(" AS files_json")).length, 2);
      assert.deepEqual(edge.stats(), { puts: 2, size: 2 });
      const tags = calls.map((response) => response.headers.get("etag"));
      assert.notEqual(tags[0], tags[1]);
      for (const [i, response] of calls.entries()) {
        const tuples = i === 1 || i === 2;
        assert.match(response.headers.get("Vary"), /X-GameWars-Manifest-Format/i);
        assert.equal(response.headers.get(format), tuples ? "tuples-v1" : null);
        const text = await response.text();
        assert.equal(tagOf(text), tags[tuples ? 1 : 0]);
        assert.equal(Array.isArray(JSON.parse(text).items[0].files[0]), tuples);
      }
      for (const [i, headers] of [{}, compact].entries()) {
        const head = await get(headers, "", "HEAD");
        assert.equal(head.headers.get("ETag"), tags[i]);
        assert.equal(await head.text(), "");
        const unchanged = await get({ ...headers, "If-None-Match": tags[i] });
        assert.equal(unchanged.status, 304);
        assert.match(unchanged.headers.get("Vary"), /X-GameWars-Manifest-Format/i);
        assert.equal(unchanged.headers.get(format), headers[format] ?? null);
        const delta = await get({
          ...headers,
          "If-None-Match": tags[1 - i],
          "X-GameWars-Known-Manifests": `${game.pubId}:${game.verId}`,
        });
        assert.equal(delta.status, 200);
        assert.equal(delta.headers.get("X-Traffic-Cache"), "HIT");
        assert.equal(delta.headers.get("X-GameWars-Feed-ETag"), tags[i]);
        assert.equal(delta.headers.get(format), headers[format] ?? null);
        assert.equal((await delta.json()).items[0].filesUnchanged, true);
        for (const mode of ["landscape", "portrait", "adaptive"]) {
          const res = await get(headers, `&orientation=${mode}`);
          assert.equal(res.headers.get(format), headers[format] ?? null);
          await res.text();
        }
      }
      assert.equal(await drain(), 0);
      assert.deepEqual(edge.stats(), { puts: 8, size: 8 });
      // 先在无边缘缓存的回源上留下对象格式标签和紧凑正文，再让旧客户端首先触发回填。
      for (const headers of [{}, compact]) {
        const response = await worker.fetch(new Request(url, { headers }), {
          ...env,
          PUBLIC_EDGE_CACHE_SECONDS: "0",
        });
        await response.text();
      }
      await edge.cache.delete(new Request(url));
      const refill = await get({ "If-None-Match": tags[0] });
      assert.equal(refill.status, 304);
      assert.equal(await drain(), 0);
      const hit = await get({});
      assert.equal(hit.headers.get("X-Traffic-Cache"), "HIT");
      assert.equal(tagOf(await hit.text()), tags[0]);
      // 让已有紧凑页过期，挂起 SWR 查到的旧结果，待下架完成后再返回。
      for (const entry of edge.entries.values()) entry.headers.set("X-Edge-Fresh-Until", "1");
      block = true;
      const stale = await get(compact);
      assert.equal(stale.headers.get("X-Traffic-Cache"), "STALE");
      await entered.promise;
      const unlist = await worker.fetch(
        new Request(`https://gamewars.test/v1/game-publications/${game.pubId}/unlist`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${await f.token("user:author")}`,
            "content-type": "application/json",
            "idempotency-key": `idem-${randomUUID()}`,
          },
          body: JSON.stringify({ revision: 1 }),
        }),
        env,
        ctx,
      );
      gate.resolve();
      assert.equal(unlist.status, 200);
      assert.equal(await drain(), 0);
      assert.equal(edge.entries.size, 0);
      for (const headers of [compact, {}])
        assert.deepEqual((await (await get(headers)).json()).items, []);
      assert.equal(await drain(), 0);
    });
  } finally {
    await f.dispose();
  }
});
