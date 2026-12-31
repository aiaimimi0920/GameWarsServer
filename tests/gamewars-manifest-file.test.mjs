import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { seedPublishedWithHtml, wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("小清单也可用于启动资源，保留小页原查询和未知类型回表", async (t) => {
  const f = await fixture();
  try {
    const a = await seedPublishedWithHtml(f, { slug: "tiny-assets", html: "abcd" });
    const paths = [
      ["game.js", "text/javascript"],
      ["game.css", "text/css"],
      ["gamewars-sdk.js", "text/javascript"],
      ["slice.json", "application/json"],
      ["clip.mp4", "video/mp4"],
      ["legacy.unknown", "application/octet-stream"],
    ];
    await f.db.batch([
      ...paths.map(([path, type]) =>
        f.db
          .prepare(
            "INSERT INTO game_version_files (version_id,path,sha256,size,content_type) VALUES (?,?,?,4,?)",
          )
          .bind(a.verId, path, a.sha, type),
      ),
      f.db.prepare("UPDATE game_versions SET file_count=7,total_bytes=28 WHERE id=?").bind(a.verId),
    ]);
    const worker = await hostWorker();
    const { db, stats } = wrapDb(f.db);
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const fetchPath = (path, headers) =>
      worker.fetch(new Request(`https://gamewars.test/v1/games/${path}`, { headers }), env);
    const asset = (path, headers) => fetchPath(`play/${a.pubId}/${path}`, headers);
    for (let i = 0; i < 2; i++) {
      const feed = await fetchPath("feed?limit=20");
      assert.equal((await feed.json()).items[0].files.length, 7);
    }
    const queries = stats.prepareSql.filter((sql) => sql.includes(" AS files_json"));
    assert.equal(queries.length, 2);
    assert.equal(queries[0], queries[1], "小清单不额外增加 D1 绑定参数");
    stats.prepareSql.length = 0;
    const known = [["index.html", "text/html"], ...paths.slice(0, -1)];
    await Promise.all(
      known.map(async ([path, type]) => {
        const res = await asset(path);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("Content-Type").split(";")[0], type);
        assert.equal(await res.text(), "abcd");
      }),
    );
    const joins = () => stats.prepareSql.filter((sql) => sql.includes("game_version_files")).length;
    t.diagnostic(
      `small startup: ${known.length} assets, ${stats.prepareSql.length} checks, ${joins()} file JOINs`,
    );
    assert.equal(stats.prepareSql.length, known.length);
    assert.equal(joins(), 0);
    const legacy = await asset("legacy.unknown");
    assert.equal(legacy.headers.get("Content-Type"), "application/octet-stream");
    assert.equal(await legacy.text(), "abcd");
    assert.equal(joins(), 1);
    await f.db.prepare("UPDATE games SET revision=revision+1 WHERE id=?").bind(a.gameId).run();
    assert.equal((await asset("game.js", { "If-None-Match": "*" })).status, 410);
  } finally {
    await f.dispose();
  }
});

test("原生首屏后首次读取多条路径省去文件 JOIN，逐次核验发布、换版和下架", async (t) => {
  const f = await fixture();
  try {
    const a = await seedPublishedWithHtml(f, { slug: "manifest-asset", html: "aaaa" });
    await f.db.batch([
      f.db
        .prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 7)
        INSERT INTO game_version_files (version_id,path,sha256,size,content_type)
        SELECT ?, 'assets/' || n || '.bin', ?,4,'application/octet-stream' FROM seq`)
        .bind(a.verId, a.sha),
      f.db.prepare("UPDATE game_versions SET file_count=8,total_bytes=32 WHERE id=?").bind(a.verId),
    ]);
    const worker = await hostWorker();
    const { db, stats } = wrapDb(f.db);
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const feed = await worker.fetch(
      new Request("https://gamewars.test/v1/games/feed?limit=20"),
      env,
    );
    assert.equal(feed.status, 200);
    const files = (await feed.json()).items[0].files;
    assert.equal(files.length, 8);
    // 单独的 DB 实例模拟没有原生完整清单、只有逐路径提示的 Web 读取。
    const web = wrapDb(f.db);
    const webAsset = (path) =>
      worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${a.pubId}/${path}`, {
          headers: { "If-None-Match": "*" },
        }),
        { ...env, DB: web.db },
      );
    const cold = await Promise.all(files.map(({ path }) => webAsset(path)));
    for (const res of cold) assert.equal(res.status, 304);
    for (const { path } of files) assert.equal((await webAsset(path)).status, 304);
    assert.equal(
      web.stats.prepareSql.filter((sql) => sql.includes("game_version_files")).length,
      8,
    );
    const asset = (path, headers) =>
      worker.fetch(
        new Request(`https://gamewars.test/v1/games/play/${a.pubId}/${path}`, { headers }),
        env,
      );
    stats.prepareSql.length = 0;
    const etag = `"${a.sha.slice(0, 32)}"`;
    for (const { path } of files) {
      const res = await asset(path, { "If-None-Match": etag });
      assert.equal(res.status, 304);
      assert.equal(res.headers.get("ETag"), etag);
      assert.equal(res.body, null);
      assert.equal(res.headers.has("Content-Type"), false);
      assert.equal(res.headers.has("Content-Length"), false);
      assert.equal(res.headers.get("X-GameWars-Content-Sha256"), a.sha);
      assert.equal(res.headers.get("Cache-Control"), "public, no-cache");
      assert.equal(res.headers.has("Content-Security-Policy"), path === "index.html");
    }
    const joins = stats.prepareSql.filter((sql) => sql.includes("game_version_files")).length;
    const checks = stats.prepareSql.filter((sql) =>
      sql.includes("FROM game_publications p"),
    ).length;
    t.diagnostic(`8 paths: file JOIN=${joins}, publication checks=${checks}`);
    assert.equal(checks, 8);
    assert.equal(joins, 0);
    // 取 Worker 的实际 SQL 而非复制测试专用查询。热读不应再访问含 manifest_json 的版本表。
    const check = stats.prepareSql.find((sql) => sql.includes("FROM game_publications p"));
    const plan = await f.db.prepare(`EXPLAIN QUERY PLAN ${check}`).bind(a.pubId).all();
    const versionStep = plan.results.find((row) => row.detail.startsWith("SEARCH v "));
    t.diagnostic(`hot version check: ${versionStep?.detail}`);
    assert.match(versionStep?.detail ?? "", /USING COVERING INDEX game_versions_play_cover/);
    const html = await asset("index.html");
    assert.equal(html.headers.get("Content-Type"), "text/html; charset=utf-8");
    assert.ok(html.headers.has("Content-Security-Policy"));
    assert.equal(await html.text(), "aaaa");
    const part = await asset("assets/1.bin", { Range: "bytes=1-2" });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("Content-Type"), "application/octet-stream");
    assert.equal(part.headers.get("Content-Range"), "bytes 1-2/4");
    assert.equal(await part.text(), "aa");
    assert.equal((await asset("assets/1.BIN")).status, 404);

    // 新版本只保留入口；旧清单中的文件不可继续返回 304。
    const v2 = randomUUID();
    await f.db.batch([
      f.db
        .prepare(`INSERT INTO game_versions
        (id, game_id, label, game_revision, title, summary, orientation, controls_json, entry_path,
         total_bytes, file_count, boot_files_json, manifest_json, state, revision, created_at, updated_at)
        SELECT ?,game_id,'v2',game_revision,title,summary,orientation,controls_json,entry_path,
         4,1,boot_files_json,manifest_json,state,revision,created_at,updated_at FROM game_versions WHERE id=?`)
        .bind(v2, a.verId),
      f.db
        .prepare(`INSERT INTO game_version_files (version_id,path,sha256,size,content_type)
        VALUES (?, 'index.html', ?, 4, 'text/html')`)
        .bind(v2, a.sha),
      f.db.prepare("UPDATE game_publications SET version_id=? WHERE id=?").bind(v2, a.pubId),
    ]);
    web.stats.prepareSql.length = 0;
    for (const { path } of files) {
      assert.equal((await webAsset(path)).status, path === "index.html" ? 304 : 404);
    }
    t.diagnostic(`8 Web paths after republish: D1 queries=${web.stats.prepareSql.length}`);
    assert.equal(web.stats.prepareSql.length, 9);
    assert.equal((await asset("assets/1.bin", { "If-None-Match": etag })).status, 404);
    stats.prepareSql.length = 0;
    assert.equal((await asset("assets/2.bin")).status, 404);
    assert.equal(stats.prepareSql.length, 1, "换版后不再反复探测旧清单");
    assert.equal((await asset("index.html", { "If-None-Match": etag })).status, 304);
    await f.db.prepare("UPDATE game_versions SET revision=revision+1 WHERE id=?").bind(v2).run();
    assert.equal((await asset("index.html", { "If-None-Match": etag })).status, 410);
    await f.db
      .prepare("UPDATE game_publications SET version_revision=version_revision+1 WHERE id=?")
      .bind(a.pubId)
      .run();
    assert.equal((await asset("index.html", { "If-None-Match": etag })).status, 304);
    await f.db
      .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
      .bind(a.pubId)
      .run();
    assert.equal((await asset("index.html", { "If-None-Match": etag })).status, 410);
  } finally {
    await f.dispose();
  }
});
