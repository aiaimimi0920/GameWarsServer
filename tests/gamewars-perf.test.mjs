import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import {
  makeExecCtx,
  makeMemoryEdgeCache,
  seedPublishedWithHtml,
  syntheticMp4,
  withFixedLengthStreamShim,
  withMockCaches,
  wrapDb,
} from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("公开边缘缓存单飞合并冷 MISS、安全吸收 404 waitUntil 并阻断下架后陈旧回填", async () => {
  const f = await fixture();
  const worker = await hostWorker();
  try {
    const seeded = await seedPublishedWithHtml(f, {
      slug: "sf-perf",
      html: "<!doctype html><h1>v1</h1>",
    });
    const edge = makeMemoryEdgeCache();
    await withMockCaches(edge.cache, async () => {
      let feedQueries = 0;
      const { db } = wrapDb(f.db, (sql, run) => {
        const isFeed =
          sql.includes("FROM game_publications p") && sql.includes("ORDER BY p.id ASC");
        if (!run) return isFeed;
        return (async () => {
          feedQueries += 1;
          await new Promise((r) => setTimeout(r, 25));
          return run();
        })();
      });
      const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "60" };
      const { ctx, drain } = makeExecCtx();
      const feedUrl = "https://gamewars.test/v1/games/feed?limit=10";

      // 12 路并发冷请求（含 GET 与 HEAD）仅触发 1 次 D1 查询与 1 次缓存写入
      const batch = await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          worker.fetch(new Request(feedUrl, { method: idx === 11 ? "HEAD" : "GET" }), env, ctx),
        ),
      );
      assert.equal(await drain(), 0);
      assert.equal(feedQueries, 1);
      assert.equal(edge.stats().puts, 1);
      const etag = batch[0].headers.get("ETag");
      assert.ok(etag);
      for (let i = 0; i < batch.length; i++) {
        assert.equal(batch[i].status, 200);
        assert.equal(batch[i].headers.get("ETag"), etag);
        if (i === 11) assert.equal(await batch[i].text(), "");
        else assert.equal((await batch[i].json()).items.length, 1);
      }

      // 并发 404 冷查询不会向 waitUntil 抛出未捕获拒绝
      const missingId = randomUUID();
      const misses = await Promise.all(
        Array.from({ length: 4 }, () =>
          worker.fetch(new Request(`https://gamewars.test/v1/games/feed/${missingId}`), env, ctx),
        ),
      );
      assert.equal(await drain(), 0);
      assert.deepEqual(
        misses.map((r) => r.status),
        [404, 404, 404, 404],
      );

      const cardsUrl = `${feedUrl}&view=cards`;
      const cards = await worker.fetch(new Request(cardsUrl), env, ctx);
      assert.equal((await cards.json()).items[0].publicationId, seeded.pubId);
      assert.equal(await drain(), 0);
      assert.equal(edge.entries.has(cardsUrl), true);
      const adaptive = "https://gamewars.test/v1/games/feed?orientation=adaptive&view=cards";
      assert.equal((await worker.fetch(new Request(adaptive), env, ctx)).status, 200);
      assert.equal(await drain(), 0);
      assert.equal(edge.entries.has(`${cardsUrl}&orientation=adaptive`), true);

      // 慢冷查在途期间执行下架，陈旧航班不得把已下架作品回填进边缘缓存
      await edge.cache.delete(new Request(feedUrl));
      const gate = Promise.withResolvers();
      const entered = Promise.withResolvers();
      const { db: raceDb } = wrapDb(f.db, (sql, run) => {
        const isFeed =
          sql.includes("FROM game_publications p") && sql.includes("ORDER BY p.id ASC");
        if (!run) return isFeed;
        return (async () => {
          const rows = await run();
          entered.resolve();
          await gate.promise;
          return rows;
        })();
      });
      const raceEnv = { ...f.env, DB: raceDb, PUBLIC_EDGE_CACHE_SECONDS: "60" };
      const inflightFeed = worker.fetch(new Request(feedUrl), raceEnv, ctx);
      await entered.promise;

      const ownerToken = await f.token("user:author");
      const unlistRes = await worker.fetch(
        new Request(`https://gamewars.test/v1/game-publications/${seeded.pubId}/unlist`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
            "idempotency-key": `idem-${randomUUID()}`,
          },
          body: JSON.stringify({ revision: 1 }),
        }),
        raceEnv,
        ctx,
      );
      assert.equal(unlistRes.status, 200);
      gate.resolve();
      await inflightFeed;
      assert.equal(await drain(), 0);
      assert.equal(edge.entries.has(feedUrl), false);
      assert.equal(edge.entries.has(cardsUrl), false);
      assert.equal(edge.entries.has(`${cardsUrl}&orientation=adaptive`), false);
      const alias = await worker.fetch(
        new Request("https://gamewars.test/v1/games/feed?view=cards"),
        env,
        ctx,
      );
      assert.deepEqual((await alias.json()).items, []);
      assert.equal(await drain(), 0);
    });
  } finally {
    await f.dispose();
  }
});

test("HEAD 忽略 Range 但保留条件校验，标签命中时不查边缘块或 R2", async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const { ctx, drain } = makeExecCtx();
    const pub = await seedPublishedWithHtml(f, { slug: "head-etag", html: "game script" });
    const url = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
    const etag = `"${pub.sha.slice(0, 32)}"`;
    let heads = 0;
    let matches = 0;
    const env = {
      ...f.env,
      OBJECTS: {
        head(key) {
          heads++;
          return f.bucket.head(key);
        },
        get: () => assert.fail("HEAD 不应读取 R2 正文"),
      },
    };
    const cache = {
      async match() {
        matches++;
      },
    };
    await withMockCaches(cache, async () => {
      const check = (tag) => {
        const headers = { Range: "bytes=1-2", "If-None-Match": tag };
        return worker.fetch(new Request(url, { method: "HEAD", headers }), env, ctx);
      };
      const hit = await check(`W/${etag}`);
      assert.deepEqual({ matches, heads }, { matches: 0, heads: 0 });
      assert.equal(hit.status, 304);
      assert.equal(hit.headers.get("ETag"), etag);
      assert.equal(hit.headers.has("Content-Length"), false);
      assert.equal(hit.body, null);
      const miss = await check('"stale"');
      assert.equal(miss.status, 200);
      assert.equal(miss.headers.get("Content-Length"), String(pub.bytes.length));
      assert.equal(miss.headers.has("Content-Range"), false);
      assert.equal(miss.body, null);
      assert.deepEqual({ matches, heads }, { matches: 1, heads: 1 });
    });
    assert.equal(await drain(), 0);
  } finally {
    await f.dispose();
  }
});

test("已发布资产复用版本文件提示与 Range/HEAD 边缘块缓存，且下架即时 410、重发即时切新版本", async () => {
  const f = await fixture();
  const worker = await hostWorker();
  try {
    const seeded = await seedPublishedWithHtml(f, {
      slug: "asset-hint",
      html: "<!doctype html><main>version-one-payload</main>",
    });
    const edge = makeMemoryEdgeCache({ supportRange: true });
    let r2Reads = 0;
    const { db, stats } = wrapDb(f.db);
    const env = {
      ...f.env,
      DB: db,
      OBJECTS: {
        head: (...args) => f.bucket.head(...args),
        get: (...args) => {
          r2Reads += 1;
          return f.bucket.get(...args);
        },
        put: (...args) => f.bucket.put(...args),
        delete: (...args) => f.bucket.delete(...args),
      },
    };
    const { ctx, drain } = makeExecCtx();
    const assetUrl = `https://gamewars.test/v1/games/play/${seeded.pubId}/index.html`;

    await withMockCaches(edge.cache, async () => {
      const r1 = await worker.fetch(new Request(assetUrl), env, ctx);
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get("X-GameWars-Blob-Cache"), "MISS");
      assert.equal(await r1.text(), "<!doctype html><main>version-one-payload</main>");
      assert.equal(await drain(), 0);
      assert.equal(r2Reads, 1);

      // 热读 GET / HEAD / Range 复用版本文件提示（不重复 JOIN game_version_files）并命中 POP 边缘块缓存
      const [r2, head, ranged] = await Promise.all([
        worker.fetch(new Request(assetUrl), env, ctx),
        worker.fetch(new Request(assetUrl, { method: "HEAD" }), env, ctx),
        worker.fetch(new Request(assetUrl, { headers: { Range: "bytes=0-14" } }), env, ctx),
      ]);
      assert.equal(r2.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(await r2.text(), "<!doctype html><main>version-one-payload</main>");
      assert.equal(head.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(head.headers.get("Content-Length"), String(seeded.bytes.byteLength));
      assert.equal(ranged.status, 206);
      assert.equal(ranged.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(await ranged.text(), "<!doctype html>");
      assert.equal(r2Reads, 1);
      assert.equal(stats.prepareSql.filter((s) => s.includes("game_version_files")).length, 1);

      // Cache API 忽略 Range 返回小整块 200 时自行切片，不将完整 200 当 206 下发。
      const noRangeEdge = makeMemoryEdgeCache({ supportRange: false });
      noRangeEdge.entries.set(
        `https://edge-blob.gamewars.internal/${seeded.sha}`,
        edge.entries.get(`https://edge-blob.gamewars.internal/${seeded.sha}`),
      );
      await withMockCaches(noRangeEdge.cache, async () => {
        const fb = await worker.fetch(
          new Request(assetUrl, { headers: { Range: "bytes=0-14" } }),
          env,
          ctx,
        );
        assert.equal(fb.status, 206);
        assert.equal(fb.headers.get("X-GameWars-Blob-Cache"), "HIT");
        assert.equal(await fb.text(), "<!doctype html>");
        assert.equal(r2Reads, 1);
      });

      // 重发布 v2 后即时切新版本；下架后即时 410
      const [v2Id, now] = [randomUUID(), Date.now()];
      const v2Html = "<!doctype html><main>version-two-fresh</main>";
      const v2Bytes = new TextEncoder().encode(v2Html);
      const v2Sha = createHash("sha256").update(v2Bytes).digest("hex");
      await f.bucket.put(`game-blobs/${v2Sha}`, v2Bytes, {
        sha256: v2Sha,
        httpMetadata: { contentType: "text/html" },
      });
      await f.db.batch([
        f.db
          .prepare(
            `INSERT INTO game_versions
              (id, game_id, label, game_revision, title, summary, orientation, controls_json, entry_path,
               total_bytes, file_count, boot_files_json, overview_clip_json, manifest_json, state, revision, created_at, updated_at)
             VALUES (?, ?, 'v2', 1, 'Title asset-hint', '摘要', 'landscape', '["touch"]', 'index.html', ?, 1, '["index.html"]', NULL, '{}', 'approved', 2, ?, ?)`,
          )
          .bind(v2Id, seeded.gameId, v2Bytes.byteLength, now, now),
        f.db
          .prepare(
            "INSERT INTO game_blobs (sha256, size, content_type, duration_ms, created_at) VALUES (?, ?, 'text/html', NULL, ?)",
          )
          .bind(v2Sha, v2Bytes.byteLength, now),
        f.db
          .prepare(
            "INSERT INTO game_version_files (version_id, path, sha256, size, content_type) VALUES (?, 'index.html', ?, ?, 'text/html')",
          )
          .bind(v2Id, v2Sha, v2Bytes.byteLength),
        f.db
          .prepare(
            "UPDATE game_publications SET version_id = ?, version_revision = 2, revision = revision + 1 WHERE id = ?",
          )
          .bind(v2Id, seeded.pubId),
      ]);
      const rV2 = await worker.fetch(new Request(assetUrl), env, ctx);
      assert.equal(await rV2.text(), v2Html);
      assert.equal(await drain(), 0);

      await f.db
        .prepare("UPDATE game_publications SET state = 'unlisted' WHERE id = ?")
        .bind(seeded.pubId)
        .run();
      const revoked = await worker.fetch(new Request(assetUrl), env, ctx);
      assert.equal(revoked.status, 410);
      assert.equal((await revoked.json()).error, "PUBLICATION_UNLISTED");
    });
  } finally {
    await f.dispose();
  }
});

test("MP4 4 KiB 滑窗合并 R2 探测、存档前置校验免 D1、损坏校验拦截与社交单批次写回读", async () => {
  const f = await fixture();
  const worker = await hostWorker();
  try {
    const token = await f.token("user:alice");
    const mp4 = syntheticMp4(12_000);
    const mp4Sha = createHash("sha256").update(mp4).digest("hex");
    const game = await f.request("POST", "/v1/games", {
      slug: "perf-upload-save",
      title: "性能回归验证",
      summary: "MP4 滑窗与存档/社交批量化",
      orientation: "landscape",
      controls: ["touch"],
    });
    assert.equal(game.status, 201);
    const [verId, now] = [randomUUID(), Date.now()];
    await f.db.batch([
      f.db
        .prepare(
          `INSERT INTO game_versions
            (id, game_id, label, game_revision, title, summary, orientation, controls_json, entry_path,
             total_bytes, file_count, boot_files_json, overview_clip_json, manifest_json, state, revision, created_at, updated_at)
           VALUES (?, ?, 'v1', 1, '性能回归验证', '摘要', 'landscape', '["touch"]', 'index.html', ?, 1, '["index.html"]', NULL, '{}', 'uploading', 1, ?, ?)`,
        )
        .bind(verId, game.body.id, mp4.byteLength, now, now),
      f.db
        .prepare(
          "INSERT INTO game_version_files (version_id, path, sha256, size, content_type) VALUES (?, 'clips/s1.mp4', ?, ?, 'video/mp4')",
        )
        .bind(verId, mp4Sha, mp4.byteLength),
    ]);

    let mp4R2Gets = 0;
    const { db, stats } = wrapDb(f.db);
    const env = {
      ...f.env,
      DB: db,
      OBJECTS: {
        head: (...args) => f.bucket.head(...args),
        put: async (key, body, opts) => {
          const payload =
            body instanceof ReadableStream
              ? new Uint8Array(await new Response(body).arrayBuffer())
              : body;
          return f.bucket.put(key, payload, opts);
        },
        delete: (...args) => f.bucket.delete(...args),
        get: (...args) => {
          mp4R2Gets += 1;
          return f.bucket.get(...args);
        },
      },
    };
    const up = await withFixedLengthStreamShim(() =>
      worker.fetch(
        new Request(
          `https://gamewars.test/v1/games/${game.body.id}/versions/${verId}/blobs/${mp4Sha}`,
          {
            method: "PUT",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/octet-stream",
              "content-length": String(mp4.byteLength),
            },
            body: mp4,
          },
        ),
        env,
      ),
    );
    assert.equal(up.status, 200);
    const upBody = await up.json();
    assert.equal(upBody.durationMs, 12_000);
    assert.equal(upBody.missingBlobCount, 0);
    assert.equal(mp4R2Gets, 1, "相邻 ftyp/mdat/moov 应落入单次 4 KiB 滑窗 R2 读取");
    assert.equal(stats.batchCalls, 1, "登记 game_blobs 与统计剩余缺块应合为一次 db.batch");

    // 非法存档请求在触达 D1 前即拒绝（0 次 D1 prepare / batch）
    const [prepBefore, batchBefore] = [stats.prepareSql.length, stats.batchCalls];
    const badSave = await worker.fetch(
      new Request(`https://gamewars.test/v1/me/games/${game.body.id}/saves/progress`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: 0, clientPlatform: "invalid-os", data: { a: 1 } }),
      }),
      env,
    );
    assert.equal(badSave.status, 400);
    assert.equal(stats.prepareSql.length, prepBefore);
    assert.equal(stats.batchCalls, batchBefore);

    // 正常写入存档后再篡改 R2 对象校验和，读档必须拒绝并隔离内部错误
    const okSave = await f.request("PUT", `/v1/me/games/${game.body.id}/saves/progress`, {
      expectedRevision: 0,
      clientPlatform: "pc",
      data: { stage: 5 },
    });
    assert.equal(okSave.status, 200);
    const row = await f.db
      .prepare("SELECT object_key FROM game_saves WHERE game_id = ? AND slot = 'progress'")
      .bind(game.body.id)
      .first();
    await f.bucket.put(row.object_key, '{"stage":9}', {
      httpMetadata: { contentType: "application/json" },
    });
    const corrupted = await f.request("GET", `/v1/me/games/${game.body.id}/saves/progress`);
    assert.equal(corrupted.status, 503);
    assert.equal(corrupted.body.error, "SERVICE_UNAVAILABLE");

    // 社交互动单批次合并写与回读
    const pub = await seedPublishedWithHtml(f, { slug: "social-batch", html: "<!doctype html>ok" });
    const socialBatchesBefore = stats.batchCalls;
    const likeRes = await worker.fetch(
      new Request(`https://gamewars.test/v1/me/games/${pub.pubId}/social/like`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      }),
      env,
    );
    assert.equal(likeRes.status, 200);
    assert.equal((await likeRes.json()).likeCount, 1);
    assert.equal(stats.batchCalls - socialBatchesBefore, 1);

    // 公开作者页边缘缓存命中并在更新作者资料后即时失效
    const creatorEdge = makeMemoryEdgeCache();
    await withMockCaches(creatorEdge.cache, async () => {
      const { ctx: cCtx, drain: cDrain } = makeExecCtx();
      const authorToken = await f.token("user:author");
      const cEnv = { ...f.env, PUBLIC_EDGE_CACHE_SECONDS: "60" };
      const prof = await worker.fetch(
        new Request("https://gamewars.test/v1/me/game-creator", {
          method: "PUT",
          headers: { authorization: `Bearer ${authorToken}`, "content-type": "application/json" },
          body: JSON.stringify({ displayName: "极速工坊", bio: "v1" }),
        }),
        cEnv,
        cCtx,
      );
      const creatorId = (await prof.json()).creator.id;
      const cUrl = `https://gamewars.test/v1/games/creators/${creatorId}`;
      const c1 = await worker.fetch(new Request(cUrl), cEnv, cCtx);
      assert.equal(c1.headers.get("X-Traffic-Cache"), "MISS");
      assert.equal((await c1.json()).creator.displayName, "极速工坊");
      assert.equal(await cDrain(), 0);

      const c2 = await worker.fetch(new Request(cUrl), cEnv, cCtx);
      assert.equal(c2.headers.get("X-Traffic-Cache"), "HIT");
      assert.equal((await c2.json()).creator.displayName, "极速工坊");

      await worker.fetch(
        new Request("https://gamewars.test/v1/me/game-creator", {
          method: "PUT",
          headers: { authorization: `Bearer ${authorToken}`, "content-type": "application/json" },
          body: JSON.stringify({ displayName: "极速工坊Pro", bio: "v2" }),
        }),
        cEnv,
        cCtx,
      );
      assert.equal(await cDrain(), 0);
      const c3 = await worker.fetch(new Request(cUrl), cEnv, cCtx);
      assert.equal(c3.headers.get("X-Traffic-Cache"), "MISS");
      assert.equal((await c3.json()).creator.displayName, "极速工坊Pro");
      assert.equal(await cDrain(), 0);
    });

    // 冷 Range 首击自动后台回填边缘块缓存，二次 Range 直接 HIT（0 新增 R2 读）
    const rangeEdge = makeMemoryEdgeCache({ supportRange: true });
    await withMockCaches(rangeEdge.cache, async () => {
      let rangeR2Gets = 0;
      const rEnv = {
        ...f.env,
        OBJECTS: {
          head: (...a) => f.bucket.head(...a),
          get: (...a) => {
            rangeR2Gets += 1;
            return f.bucket.get(...a);
          },
          put: (...a) => f.bucket.put(...a),
          delete: (...a) => f.bucket.delete(...a),
        },
      };
      const { ctx: rCtx, drain: rDrain } = makeExecCtx();
      const pUrl = `https://gamewars.test/v1/games/play/${pub.pubId}/index.html`;
      const firstRange = await worker.fetch(
        new Request(pUrl, { headers: { Range: "bytes=0-4" } }),
        rEnv,
        rCtx,
      );
      assert.equal(firstRange.status, 206);
      assert.equal(firstRange.headers.get("X-GameWars-Blob-Cache"), "MISS");
      assert.equal(await firstRange.text(), "<!doc");
      assert.equal(await rDrain(), 0);
      assert.equal(rangeR2Gets, 1, "小块冷 Range 切片和回填共用一次整块读取");

      const secondRange = await worker.fetch(
        new Request(pUrl, { headers: { Range: "bytes=5-14" } }),
        rEnv,
        rCtx,
      );
      assert.equal(secondRange.status, 206);
      assert.equal(secondRange.headers.get("X-GameWars-Blob-Cache"), "HIT");
      assert.equal(await secondRange.text(), "type html>");
      assert.equal(rangeR2Gets, 1, "热 Range 命中 POP 边缘块缓存，零 R2 读");
    });
  } finally {
    await f.dispose();
  }
});
