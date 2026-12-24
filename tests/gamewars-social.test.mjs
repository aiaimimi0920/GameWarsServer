import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { hostWorker } from "./worker-fixture.mjs";

async function seedPublishedGame(f, slug, owner = "user:author") {
  const gameId = randomUUID();
  const verId = randomUUID();
  const pubId = randomUUID();
  const now = Date.now();
  await f.db.batch([
    f.db
      .prepare(
        `INSERT INTO games (id, owner, slug, title, summary, orientation, controls_json, state, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, '摘要', 'landscape', '["touch"]', 'active', 1, ?, ?)`,
      )
      .bind(gameId, owner, slug, `Title ${slug}`, now, now),
    f.db
      .prepare(
        "INSERT INTO game_creators (id, owner) VALUES (lower(hex(randomblob(16))), ?) ON CONFLICT(owner) DO NOTHING",
      )
      .bind(owner),
    f.db
      .prepare(
        `INSERT INTO game_versions
          (id, game_id, label, game_revision, title, summary, orientation, controls_json, entry_path,
           total_bytes, file_count, boot_files_json, overview_clip_json, manifest_json, state, revision, created_at, updated_at)
         VALUES (?, ?, 'v1', 1, ?, '摘要', 'landscape', '["touch"]', 'index.html', 128, 1, '["index.html"]', NULL, '{}', 'approved', 2, ?, ?)`,
      )
      .bind(verId, gameId, `Title ${slug}`, now, now),
    f.db
      .prepare(
        `INSERT INTO game_publications (id, game_id, version_id, version_revision, state, revision, published_at, updated_at)
         VALUES (?, ?, ?, 2, 'published', 1, ?, ?)`,
      )
      .bind(pubId, gameId, verId, now, now),
  ]);
  return { gameId, verId, pubId };
}

test("就绪探针、创作者资料、喜欢/收藏/关注幂等互动、下架隔离与定时清理预览票据", async () => {
  const f = await fixture();
  try {
    const health = await f.request("GET", "/healthz", undefined, { token: null });
    assert.equal(health.status, 200);
    assert.equal(health.body.service, "gamewars");

    const ready = await f.request("GET", "/readyz", undefined, { token: null });
    assert.equal(ready.status, 200);
    assert.equal(ready.body.status, "ready");

    const first = await seedPublishedGame(f, "first-war");
    const second = await seedPublishedGame(f, "second-war");

    const profile = await f.request(
      "PUT",
      "/v1/me/game-creator",
      { displayName: "星刃工坊", bio: "专注高速爽点动作" },
      { principal: "user:author" },
    );
    assert.equal(profile.status, 200);
    assert.equal(profile.body.creator.displayName, "星刃工坊");

    // 禁止自关注
    const selfFollow = await f.request(
      "PUT",
      `/v1/me/games/${first.pubId}/social/follow`,
      { enabled: true },
      { principal: "user:author" },
    );
    assert.equal(selfFollow.status, 409);

    // 并发点赞幂等
    const likes = await Promise.all([
      f.request(
        "PUT",
        `/v1/me/games/${first.pubId}/social/like`,
        { enabled: true },
        { principal: "user:player" },
      ),
      f.request(
        "PUT",
        `/v1/me/games/${first.pubId}/social/like`,
        { enabled: true },
        { principal: "user:player" },
      ),
    ]);
    assert.deepEqual(
      likes.map((r) => r.body.likeCount),
      [1, 1],
    );

    await f.request(
      "PUT",
      `/v1/me/games/${first.pubId}/social/bookmark`,
      { enabled: true },
      { principal: "user:player" },
    );
    const followRes = await f.request(
      "PUT",
      `/v1/me/games/${first.pubId}/social/follow`,
      { enabled: true },
      { principal: "user:player" },
    );
    assert.equal(followRes.body.followerCount, 1);
    const pubSocial = await f.request("GET", `/v1/games/feed/${first.pubId}/social`, undefined, {
      token: null,
    });
    assert.equal(pubSocial.body.followerCount, 1);

    const followed = await f.request("GET", "/v1/me/game-social?kind=follow", undefined, {
      principal: "user:player",
    });
    assert.equal(followed.body.items.length, 2);
    assert.deepEqual(Object.keys(followed.body.items[0]).sort(), [
      "gameId",
      "publicationId",
      "summary",
      "title",
    ]);
    const library = (suffix, principal = "user:player") =>
      f.request("GET", `/v1/me/game-social?kind=${suffix}&view=cards`, undefined, { principal });
    const page = await library("follow&limit=1");
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.equal(page.body.items.length, 1);
    assert.equal(page.body.nextAfter, followed.body.items[0].publicationId);
    const tail = await library(`follow&limit=1&after=${page.body.nextAfter}`);
    assert.equal(tail.body.items[0].publicationId, followed.body.items[1].publicationId);
    assert.equal(tail.body.nextAfter, null);
    assert.deepEqual((await library("follow", "user:other")).body.items, []);
    for (const kind of ["like", "bookmark"]) {
      const result = await library(kind);
      assert.deepEqual(
        result.body.items.map((item) => item.publicationId),
        [first.pubId],
      );
    }

    // 下架后从公开作者列表、社交读取与玩家收藏列表中立即隐藏
    await f.db
      .prepare("UPDATE game_publications SET state = 'unlisted' WHERE id = ?")
      .bind(first.pubId)
      .run();
    assert.equal(
      (await f.request("GET", `/v1/games/feed/${first.pubId}/social`, undefined, { token: null }))
        .status,
      404,
    );
    const bookmarks = await f.request("GET", "/v1/me/game-social?kind=bookmark", undefined, {
      principal: "user:player",
    });
    assert.deepEqual(bookmarks.body.items, []);
    assert.deepEqual((await library("bookmark")).body.items, []);

    const authorWorks = await f.request(
      "GET",
      `/v1/games/creators/${profile.body.creator.id}`,
      undefined,
      { token: null },
    );
    assert.equal(authorWorks.body.creator.followerCount, 1);
    assert.equal(authorWorks.body.items.length, 1);
    assert.equal(authorWorks.body.items[0].publicationId, second.pubId);

    // 定时任务自动回收过期预览票据
    await f.db
      .prepare(
        "INSERT INTO game_preview_tickets (ticket_sha256, version_id, principal, expires_at, created_at) VALUES (?, ?, 'user:author', ?, ?)",
      )
      .bind("a".repeat(64), second.verId, Date.now() - 5000, Date.now() - 10000)
      .run();
    const worker = await hostWorker();
    await worker.scheduled({}, f.env);
    const left = await f.db.prepare("SELECT count(*) AS n FROM game_preview_tickets").first();
    assert.equal(left.n, 0);
  } finally {
    await f.dispose();
  }
});
