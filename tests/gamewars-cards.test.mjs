import assert from "node:assert/strict";
import test from "node:test";
import {
  api,
  fetchFeedCard,
  setCredential,
  setSession,
  stopRequests,
} from "../src/web/api.client.js";
import { fixture } from "./fixture.mjs";
import {
  makeExecCtx,
  makeMemoryEdgeCache,
  seedPublishedWithHtml,
  withMockCaches,
  wrapDb,
} from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("原生增量刷新：不同客户端共用完整页，换版不复用，完整页标签仍可 304", async () => {
  const f = await fixture();
  try {
    const a = await seedPublishedWithHtml(f, { slug: "delta-a", html: "first" });
    const b = await seedPublishedWithHtml(f, { slug: "delta-b", html: "second" });
    const edge = makeMemoryEdgeCache();
    const worker = await hostWorker();
    await withMockCaches(edge.cache, async () => {
      const { ctx, drain } = makeExecCtx();
      const { db, stats } = wrapDb(f.db);
      const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "60" };
      const url = "https://gamewars.test/v1/games/feed?limit=20";
      const pair = (g) => `${g.pubId}:${g.verId}`;
      const get = (hint, tag = '"old"', suffix = "") => {
        const headers = hint === undefined ? {} : { "X-GameWars-Known-Manifests": hint };
        if (tag) headers["If-None-Match"] = tag;
        return worker.fetch(new Request(url + suffix, { headers }), env, ctx);
      };
      const first = await get(`${pair(a)},${b.pubId}:${a.verId}`);
      assert.equal(await drain(), 0);
      assert.equal(first.status, 200);
      assert.equal(first.headers.get("Cache-Control"), "private, no-store");
      assert.equal(first.headers.get("ETag"), null);
      const tag = first.headers.get("X-GameWars-Feed-ETag");
      assert.ok(tag);
      const find = (page, g) => page.items.find((i) => i.publicationId === g.pubId);
      const delta = await first.json();
      assert.equal(find(delta, a).filesUnchanged, true);
      assert.ok(!("files" in find(delta, a)));
      assert.equal(find(delta, b).files[0].sha256, b.sha);
      const other = await (await get(pair(b))).json();
      assert.equal(find(other, b).filesUnchanged, true);
      assert.equal(find(other, a).files[0].sha256, a.sha);
      const full = await get();
      assert.equal(full.headers.get("ETag"), tag);
      assert.match(full.headers.get("Vary"), /X-GameWars-Known-Manifests/i);
      assert.ok(
        (await full.json()).items.every((i) => i.files.length === 1 && !("filesUnchanged" in i)),
      );
      const unchanged = await get(pair(a), tag);
      assert.equal(unchanged.status, 304);
      assert.equal(await unchanged.text(), "");
      assert.equal(edge.stats().puts, 1);
      assert.equal(
        stats.prepareSql.filter((sql) => sql.includes("FROM game_publications p")).length,
        1,
      );
      for (const hint of ["bad", "", `${pair(a)},${pair(a)}`, Array(21).fill(pair(a)).join(",")]) {
        assert.equal((await get(hint)).status, 400);
      }
      assert.equal((await get(pair(a), null)).status, 400);
      assert.equal((await get(pair(a), '"old"', "&view=cards")).status, 400);
    });
  } finally {
    await f.dispose();
  }
});

test("原生首屏回源只重读换版文件，隔离在途快照并重新检查上架状态", async (t) => {
  const f = await fixture();
  try {
    const a = await seedPublishedWithHtml(f, { slug: "snapshot-a", html: "aaaa" });
    const b = await seedPublishedWithHtml(f, { slug: "snapshot-b", html: "bbbb" });
    for (const { verId } of [a, b]) {
      await f.db.batch([
        f.db
          .prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 511)
          INSERT INTO game_version_files (version_id, path, sha256, size, content_type)
          SELECT ?, 'assets/' || n || '.bin', lower(hex(randomblob(32))), 16, 'application/octet-stream' FROM seq`)
          .bind(verId),
        f.db
          .prepare("UPDATE game_versions SET file_count=512,total_bytes=8180 WHERE id=?")
          .bind(verId),
      ]);
    }
    const worker = await hostWorker();
    const pages = [];
    const captured = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { db } = wrapDb(f.db, (sql, run) => {
      if (!run) return sql.includes(" AS files_json");
      return run().then(async (page) => {
        pages.push(page);
        if (pages.length === 2) {
          captured.resolve();
          await release.promise;
        }
        return page;
      });
    });
    const url = "https://gamewars.test/v1/games/feed?limit=20";
    const get = (headers = {}, binding = db) =>
      worker.fetch(new Request(url, { headers }), {
        ...f.env,
        DB: binding,
        PUBLIC_EDGE_CACHE_SECONDS: "0",
      });
    const cold = await get();
    const tag = cold.headers.get("etag");
    const original = await cold.text();
    const inFlight = get();
    await Promise.race([captured.promise, inFlight.then(() => assert.fail("第二次查询未截获"))]);
    const next = crypto.randomUUID();
    try {
      await f.db.batch([
        f.db
          .prepare(`INSERT INTO game_versions (id,game_id,label,game_revision,title,summary,orientation,
          controls_json,entry_path,total_bytes,file_count,boot_files_json,manifest_json,state,revision,created_at,updated_at)
          SELECT ?,game_id,'v2',game_revision,title,summary,orientation,controls_json,entry_path,total_bytes,
          file_count,boot_files_json,manifest_json,state,revision,created_at,updated_at FROM game_versions WHERE id=?`)
          .bind(next, a.verId),
        f.db
          .prepare(`INSERT INTO game_version_files (version_id,path,sha256,size,content_type)
          SELECT ?,path,lower(hex(randomblob(32))),size,content_type FROM game_version_files WHERE version_id=?`)
          .bind(next, a.verId),
        f.db
          .prepare("UPDATE game_publications SET version_id=?,revision=revision+1 WHERE id=?")
          .bind(next, a.pubId),
      ]);
      const delta = await get({
        "If-None-Match": tag,
        "X-GameWars-Known-Manifests": `${a.pubId}:${a.verId},${b.pubId}:${b.verId}`,
      });
      const updated = delta.headers.get("X-GameWars-Feed-ETag");
      assert.ok(updated && updated !== tag);
      const { items } = await delta.json();
      assert.equal(items.find((i) => i.publicationId === b.pubId).filesUnchanged, true);
      const changed = items.find((i) => i.publicationId === a.pubId);
      assert.equal(changed.versionId, next);
      assert.equal(changed.files.length, 512);
      const [first, unchanged, swapped] = pages;
      assert.equal(pages.length, 3);
      assert.ok(unchanged.results.every((r) => r.files_json === null));
      assert.deepEqual(
        swapped.results.filter((r) => r.files_json !== null).map((r) => r.version_id),
        [next],
      );
      assert.ok(unchanged.meta.rows_read < 64);
      assert.ok(swapped.meta.rows_read < first.meta.rows_read - 450);
      t.diagnostic(
        `D1 rows_read: ${first.meta.rows_read} → ${unchanged.meta.rows_read}，单款换版 ${swapped.meta.rows_read}`,
      );
      const full = await get();
      const separate = await get({}, wrapDb(f.db).db);
      assert.equal(full.headers.get("etag"), updated);
      assert.equal(await full.text(), await separate.text());
      assert.ok(pages[3].results.every((r) => r.files_json === null));
      await f.db.prepare("UPDATE games SET revision=revision+1 WHERE id=?").bind(b.gameId).run();
      const hidden = await get({ "If-None-Match": updated });
      assert.deepEqual(
        (await hidden.json()).items.map((i) => i.publicationId),
        [a.pubId],
      );
    } finally {
      release.resolve();
    }
    assert.equal(await (await inFlight).text(), original);
    const latest = await get();
    assert.equal((await latest.json()).items[0].versionId, next);
    assert.equal(pages.at(-1).results[0].files_json, null, "迟到的查询不能覆盖新版快照");
  } finally {
    await f.dispose();
  }
});

test("翻页探针不展开下一款的文件和切片，每页只查一次且不跳项", async (t) => {
  const f = await fixture();
  try {
    const games = [];
    for (const slug of ["page-a", "page-b", "page-c"]) {
      games.push(await seedPublishedWithHtml(f, { slug, html: slug }));
    }
    games.sort((a, b) => a.pubId.localeCompare(b.pubId));
    await f.db.batch([
      f.db
        .prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 511)
          INSERT INTO game_version_files (version_id, path, sha256, size, content_type)
          SELECT ?, 'assets/' || n || '.bin', lower(hex(randomblob(32))), 16, 'application/octet-stream' FROM seq`)
        .bind(games[1].verId),
      f.db
        .prepare("UPDATE game_versions SET file_count=512, total_bytes=8182 WHERE id=?")
        .bind(games[1].verId),
      ...games.map((g) =>
        f.db
          .prepare(
            "INSERT INTO game_reactions (principal,kind,game_id) VALUES ('user:player','like',?)",
          )
          .bind(g.gameId),
      ),
    ]);
    const worker = await hostWorker();
    const pages = [];
    const { db } = wrapDb(f.db, (sql, run) => {
      if (!run) return sql.includes("FROM game_publications p");
      return run().then((result) => {
        pages.push(result);
        return result;
      });
    });
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const auth = { authorization: `Bearer ${await f.token("user:player")}` };
    for (const [path, headers] of [
      ["games/feed?limit=1", {}],
      ["games/feed?limit=1&view=cards", {}],
      ["me/game-social?kind=like&limit=1&view=cards", auth],
    ]) {
      let after = "";
      for (const [index, game] of games.entries()) {
        const response = await worker.fetch(
          new Request(`https://gamewars.test/v1/${path}${after}`, { headers }),
          env,
        );
        assert.equal(response.status, 200);
        const { items, nextAfter } = await response.json();
        assert.deepEqual(
          items.map((item) => item.publicationId),
          [game.pubId],
        );
        assert.equal(nextAfter, index === 2 ? null : game.pubId);
        after = `&after=${nextAfter}`;
        assert.equal(pages.length, 1);
        const { results, meta } = pages.pop();
        if (index === 0)
          t.diagnostic(
            `${path}: D1 rows_read=${meta.rows_read}, result_bytes=${Buffer.byteLength(JSON.stringify(results))}`,
          );
        if (!path.includes("cards")) {
          assert.equal(results.length, 1);
          assert.equal(items[0].files.length, index === 1 ? 512 : 1);
          if (index === 0) assert.ok(meta.rows_read < 64, "不应读取下一款的 512 行文件");
        }
      }
    }
  } finally {
    await f.dispose();
  }
});

test("公开首屏与身份恢复不互相取消，切换账号及显式停止仍取消在途请求", async () => {
  const original = globalThis.fetch;
  const url = "/v1/games/feed?limit=10&view=cards";
  const requests = [];
  globalThis.fetch = (path, options) => {
    const gate = Promise.withResolvers();
    requests.push({ path, options, finish: () => gate.resolve(Response.json({ items: [] })) });
    return gate.promise;
  };
  try {
    for (const authFirst of [true, false]) {
      setCredential("");
      const page = api(url, { publicRead: true });
      const req = requests.at(-1);
      assert.equal(req.options.credentials, "omit");
      assert.deepEqual(req.options.headers, {});
      if (authFirst) setSession("a".repeat(64));
      assert.equal(req.options.signal.aborted, false);
      req.finish();
      assert.deepEqual(await page, { items: [] });
      if (!authFirst) setSession("a".repeat(64));
    }
    const privatePage = api("/v1/me/game-social?kind=like&view=cards");
    const personal = requests.at(-1);
    assert.equal(personal.options.cache, "no-store");
    assert.equal(personal.options.credentials, "same-origin");
    setSession("b".repeat(64));
    assert.equal(personal.options.signal.aborted, true);
    personal.finish();
    await assert.rejects(privatePage, { name: "AbortError" });
    const id = "a".repeat(36);
    const controller = new AbortController();
    const detail = fetchFeedCard(id, controller.signal, true);
    const request = requests.at(-1);
    assert.equal(request.path, `/v1/games/feed/${id}?view=cards`);
    assert.equal(request.options.credentials, "omit");
    assert.deepEqual(request.options.headers, {});
    assert.equal(request.options.cache, "no-cache");
    controller.abort();
    assert.equal(request.options.signal.aborted, true);
    request.finish();
    await assert.rejects(detail, { name: "AbortError" });
    await assert.rejects(
      api(`/v1/games/feed/${id}/social?view=cards`, { publicRead: true }),
      /INVALID_PUBLIC_API_PATH/,
    );
    const publicPage = api(url, { publicRead: true });
    stopRequests();
    requests.at(-1).finish();
    await assert.rejects(publicPage, { name: "AbortError" });
  } finally {
    globalThis.fetch = original;
    setCredential("");
  }
});

test("512 文件作品：卡片 SQL 不访问文件表，个人列表单次查询返回同一可玩卡片", async (t) => {
  const f = await fixture();
  try {
    const { pubId, verId, gameId } = await seedPublishedWithHtml(f, {
      slug: "cards",
      html: "html",
    });
    await f.db.batch([
      f.db
        .prepare(
          `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 511)
         INSERT INTO game_version_files (version_id, path, sha256, size, content_type)
         SELECT ?, 'assets/' || n || '.bin', lower(hex(randomblob(32))), 16, 'application/octet-stream' FROM seq`,
        )
        .bind(verId),
      f.db
        .prepare("UPDATE game_versions SET file_count = 512, total_bytes = 8180 WHERE id = ?")
        .bind(verId),
      f.db
        .prepare(
          `INSERT INTO game_version_slices (version_id, ordinal, slice_id, title, loadout_tags_json,
          clip_path, duration_ms, preload_files_json, preload_bytes, preset_path)
         VALUES (?, 0, 'boss', '挑战', '["双刀"]', 'clip.mp4', 12000, '["assets/1.bin"]', 16, 'preset.json')`,
        )
        .bind(verId),
      f.db
        .prepare(
          "INSERT INTO game_reactions (principal, kind, game_id) VALUES ('user:player', 'like', ?)",
        )
        .bind(gameId),
    ]);
    const worker = await hostWorker();
    let manifest;
    const { db, stats } = wrapDb(f.db, (sql, run) => {
      if (!run) return sql.includes(" AS files_json");
      return run().then((page) => {
        manifest = page.results[0].files_json;
        return page;
      });
    });
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const fullUrl = "https://gamewars.test/v1/games/feed?limit=10";
    const response = await worker.fetch(new Request(fullUrl), env);
    const full = await response.text();
    const expected = JSON.parse(full);
    const rows = await f.db
      .prepare(
        "SELECT path, sha256, size FROM game_version_files WHERE version_id=? ORDER BY path ASC",
      )
      .bind(verId)
      .all();
    assert.equal(rows.results.length, 512);
    assert.deepEqual(expected.items[0].files, rows.results);
    assert.ok(Buffer.byteLength(manifest) < Buffer.byteLength(JSON.stringify(rows.results)) * 0.85);
    const detailUrl = `https://gamewars.test/v1/games/feed/${pubId}`;
    const detailRows = async () => {
      const sql = stats.prepareSql.find((s) => s.includes("FROM game_publications p"));
      return (await f.db.prepare(sql).bind(pubId).all()).meta.rows_read;
    };
    stats.prepareSql.length = 0;
    const detail = await worker.fetch(new Request(detailUrl), env);
    const detailJson = await detail.text();
    assert.deepEqual(JSON.parse(detailJson), expected.items[0]);
    const fullRows = await detailRows();
    const etag = response.headers.get("etag");
    assert.ok(etag);
    const recheck = await worker.fetch(
      new Request(fullUrl, { headers: { "If-None-Match": etag } }),
      env,
    );
    assert.equal(recheck.status, 304);
    assert.equal(await recheck.text(), "");
    delete expected.items[0].files;
    stats.prepareSql.length = 0;
    const cardUrl = `${detailUrl}?view=cards`;
    const card = await worker.fetch(
      new Request(cardUrl, {
        headers: { "If-None-Match": detail.headers.get("etag") },
      }),
      env,
    );
    assert.equal(card.status, 200);
    const cardJson = await card.text();
    assert.deepEqual(JSON.parse(cardJson), expected.items[0]);
    assert.ok(!stats.prepareSql.some((sql) => sql.includes("game_version_files")));
    const cardRows = await detailRows();
    t.diagnostic(
      `detail bytes: ${Buffer.byteLength(detailJson)} -> ${Buffer.byteLength(cardJson)}, rows_read: ${fullRows} -> ${cardRows}`,
    );
    assert.ok(cardRows < 20 && fullRows >= cardRows + 512);
    assert.ok(Buffer.byteLength(cardJson) < Buffer.byteLength(detailJson) / 10);
    const cardTag = card.headers.get("etag");
    assert.ok(cardTag);
    const unchanged = await worker.fetch(
      new Request(cardUrl, { headers: { "If-None-Match": cardTag } }),
      env,
    );
    assert.equal(unchanged.status, 304);
    const head = await worker.fetch(new Request(cardUrl, { method: "HEAD" }), env);
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("etag"), cardTag);
    assert.equal(await head.text(), "");
    for (const query of [
      "view=",
      "view=bad",
      "view=cards&view=cards",
      "view=ca%72ds",
      "view=cards&x=1",
    ]) {
      const invalid = await worker.fetch(new Request(`${detailUrl}?${query}`), env);
      assert.equal(invalid.status, 400);
    }
    const auth = { authorization: `Bearer ${await f.token("user:player")}` };
    for (const [url, headers] of [
      [fullUrl, {}],
      ["https://gamewars.test/v1/me/game-social?kind=like", auth],
    ]) {
      stats.prepareSql.length = 0;
      const res = await worker.fetch(new Request(`${url}&view=cards`, { headers }), env);
      assert.equal(res.status, 200);
      const cards = await res.text();
      assert.deepEqual(JSON.parse(cards), expected);
      assert.equal(
        stats.prepareSql.filter((sql) => sql.includes("FROM game_publications p")).length,
        1,
      );
      assert.ok(!stats.prepareSql.some((sql) => sql.includes("game_version_files")));
      if (url === fullUrl) {
        t.diagnostic(
          `原始 JSON 字节：完整 ${Buffer.byteLength(full)}，卡片 ${Buffer.byteLength(cards)}`,
        );
      }
      for (const view of ["", "bad", "cards&view=cards"]) {
        const invalid = await worker.fetch(new Request(`${url}&view=${view}`, { headers }), env);
        assert.equal(invalid.status, 400);
      }
    }
  } finally {
    await f.dispose();
  }
});
