import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { checkSuccessorOrder } from "./library-successor.mjs";
import { wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("个人互动库按关系定位少量作品，不能逐条探测整个在架目录", async (t) => {
  const f = await fixture();
  try {
    const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    await f.db.batch(
      [
        `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1500)
       INSERT INTO games SELECT printf('00000000-0000-4000-8000-%012d',n), 'author-'||n,
         'item-'||n, '作品', '', 'landscape', '[]', 'active', 1, 1, 1 FROM seq`,
        "INSERT INTO game_creators (id,owner) SELECT lower(hex(randomblob(16))),owner FROM games",
        `INSERT INTO game_versions (id,game_id,label,game_revision,title,summary,orientation,controls_json,
         entry_path,total_bytes,file_count,boot_files_json,manifest_json,state,revision,created_at,updated_at)
       SELECT id,id,'v1',1,title,summary,orientation,controls_json,'index.html',1,1,'[]','{}','approved',1,1,1 FROM games`,
        "INSERT INTO game_publications SELECT id,id,id,1,'published',1,1,1 FROM games",
        `INSERT INTO game_reactions SELECT 'user:sparse','like',id FROM games WHERE owner IN ('author-1498','author-1500')`,
        `INSERT INTO game_creator_follows SELECT 'user:sparse',id FROM game_creators WHERE owner IN ('author-1498','author-1500')`,
        "INSERT INTO game_reactions SELECT 'user:dense','like',id FROM games",
        "INSERT INTO game_creator_follows SELECT 'user:dense',id FROM game_creators",
      ].map((sql) => f.db.prepare(sql)),
    );
    const worker = await hostWorker();
    const reads = [];
    const { db } = wrapDb(f.db, (sql, run) => {
      if (!run) return sql.includes("game_publications");
      return run().then((result) => {
        reads.push(result.meta.rows_read);
        return result;
      });
    });
    const cost = {};
    for (const principal of ["sparse", "dense"]) {
      const headers = { authorization: `Bearer ${await f.token(`user:${principal}`)}` };
      for (const kind of ["like", "follow", "bookmark"]) {
        for (const view of ["", "&view=cards"]) {
          const url = `https://gamewars.test/v1/me/game-social?kind=${kind}&limit=2${view}`;
          const res = await worker.fetch(new Request(url, { headers }), { ...f.env, DB: db });
          assert.equal(res.status, 200);
          const page = await res.json();
          const expected = kind === "bookmark" ? [] : principal === "dense" ? [1, 2] : [1498, 1500];
          assert.deepEqual(
            page.items.map((entry) => entry.publicationId),
            expected.map(id),
          );
          assert.equal(page.nextAfter, principal === "dense" && expected.length ? id(2) : null);
          assert.equal(reads.length, 1);
          cost[`${principal}/${kind}${view}`] = reads.pop();
        }
      }
    }
    t.diagnostic(JSON.stringify(cost));
    for (const [path, rows] of Object.entries(cost)) assert.ok(rows < 50, `${path}: ${rows}`);
    const denseCosts = {};
    const denseHeaders = { authorization: `Bearer ${await f.token("user:dense")}` };
    for (const kind of ["like", "follow"]) {
      for (const [after, limit] of [
        [0, 20],
        [400, 30],
        [1498, 20],
        [1500, 1],
      ]) {
        const params = new URLSearchParams({ kind, view: "cards", limit: String(limit) });
        if (after) params.set("after", id(after));
        const res = await worker.fetch(
          new Request(`https://gamewars.test/v1/me/game-social?${params}`, {
            headers: denseHeaders,
          }),
          { ...f.env, DB: db },
        );
        assert.equal(res.status, 200);
        const page = await res.json();
        const length = Math.min(1500 - after, limit);
        assert.deepEqual(
          page.items.map((item) => item.publicationId),
          Array.from({ length }, (_, i) => id(after + i + 1)),
        );
        assert.equal(page.nextAfter, after + limit < 1500 ? id(after + limit) : null);
        assert.equal(reads.length, 1);
        denseCosts[`${kind}/${after}/${limit}`] = reads.pop();
      }
    }
    t.diagnostic(`dense rows_read: ${JSON.stringify(denseCosts)}`);
    // 关系集中在目录尾部；只有第一条命中也不能误判为连续命中。
    const tailCosts = {};
    for (const [count, limit] of [
      [9, 2],
      [32, 2],
      [64, 2],
      [65, 20],
      [80, 20],
      [81, 20],
      [128, 20],
      [129, 20],
      [256, 20],
      [257, 20],
    ]) {
      const principal = `user:tail-${count}`;
      const first = 1502 - count;
      await f.db.batch([
        f.db
          .prepare("INSERT INTO game_reactions SELECT ?, 'like',id FROM games WHERE id=? OR id>=?")
          .bind(principal, id(1), id(first)),
        f.db
          .prepare(`INSERT INTO game_creator_follows SELECT ?, c.id FROM game_creators c
          JOIN games g ON g.owner=c.owner WHERE g.id=? OR g.id>=?`)
          .bind(principal, id(1), id(first)),
      ]);
      const headers = { authorization: `Bearer ${await f.token(principal)}` };
      for (const kind of ["like", "follow"]) {
        for (const after of [0, 700, first]) {
          const params = new URLSearchParams({ kind, view: "cards" });
          if (limit !== 20) params.set("limit", String(limit));
          if (after) params.set("after", id(after));
          const url = `https://gamewars.test/v1/me/game-social?${params}`;
          const res = await worker.fetch(new Request(url, { headers }), { ...f.env, DB: db });
          assert.equal(res.status, 200);
          const page = await res.json();
          const expected = after ? [] : [1];
          for (let n = Math.max(first, after + 1); expected.length < limit; n++) expected.push(n);
          assert.deepEqual(
            page.items.map((entry) => entry.publicationId),
            expected.map(id),
          );
          assert.equal(page.nextAfter, id(expected.at(-1)));
          assert.equal(reads.length, 1);
          tailCosts[`${count}/${kind}/${after}/${limit}`] = reads.pop();
        }
      }
    }
    t.diagnostic(`tail rows_read: ${JSON.stringify(tailCosts)}`);
    for (const [path, rows] of Object.entries(tailCosts)) {
      const [count, , after, limit] = path.split("/").map(Number);
      // 候选超限后沿发布游标找稀疏关系，未关注作品只读发布、游戏和作者，不应逐项读版本。
      const follow = path.includes("/follow/");
      const scanCost = follow ? 3 : 1;
      // 中等库会额外探测第 2–13 个发布；只为新覆盖的区间计入有界探测，不放宽原顺扫上限。
      const sampled = count > Math.max(64, 4 * limit) && count <= (follow ? 256 : 128);
      const budget =
        after > 700
          ? 10 + 8 * (limit + 1)
          : count > Math.max(64, 4 * limit)
            ? Math.min(
                600 + scanCost * (1500 - after),
                sampled ? 10 * count + 40 + 13 * scanCost : Infinity,
              )
            : 10 * count + 40;
      assert.ok(rows < budget, `${path}: ${rows}`);
    }
    await checkEmptyCreators(f, worker, db, reads, id, t);
    await checkDistributed(f, worker, db, reads, id, t);
    await checkSmallAndLastPages(f, worker, db, reads, id, t);
    await checkSuccessorOrder(f, worker, db, reads, id, t);
    for (const [path, rows] of Object.entries(denseCosts)) {
      const [, after, limit] = path.split("/").map(Number);
      const budget = 10 + 8 * Math.min(limit + 1, 1500 - after);
      assert.ok(rows <= budget, `${path}: ${rows}`);
    }
    for (const kind of ["like", "follow"]) {
      assert.ok(cost[`dense/${kind}`] <= 34 && cost[`dense/${kind}&view=cards`] <= 34);
    }
    // 关系连续，但第 2 个版本已失效。不能为了查找不存在的下一项而扫完整个目录。
    await f.db.batch([
      f.db
        .prepare("INSERT INTO game_reactions SELECT 'user:stale','like',id FROM games WHERE id<=?")
        .bind(id(3)),
      f.db
        .prepare(`INSERT INTO game_creator_follows SELECT 'user:stale',c.id FROM game_creators c
        JOIN games g ON g.owner=c.owner WHERE g.id<=?`)
        .bind(id(3)),
      f.db.prepare("UPDATE game_versions SET revision=2 WHERE id=?").bind(id(2)),
    ]);
    const headers = { authorization: `Bearer ${await f.token("user:stale")}` };
    await checkDistributed(f, worker, db, reads, id, t, true);
    for (const kind of ["like", "follow"]) {
      const url = `https://gamewars.test/v1/me/game-social?kind=${kind}&limit=2&view=cards`;
      const res = await worker.fetch(new Request(url, { headers }), { ...f.env, DB: db });
      assert.equal(res.status, 200);
      const page = await res.json();
      assert.deepEqual(
        page.items.map((item) => item.publicationId),
        [id(1), id(3)],
      );
      assert.equal(page.nextAfter, null);
      assert.equal(reads.length, 1);
      const rows = reads.pop();
      t.diagnostic(`stale/${kind}: ${rows}`);
      assert.ok(rows < 70, `stale/${kind}: ${rows}`);
      // 同一条失效版本，超出候选预算的大库必须继续向后补齐，不能复用原始前缀。
      const dense = await worker.fetch(new Request(url, { headers: denseHeaders }), {
        ...f.env,
        DB: db,
      });
      assert.equal(dense.status, 200);
      const next = await dense.json();
      assert.deepEqual(
        next.items.map((item) => item.publicationId),
        [id(1), id(3)],
      );
      assert.equal(next.nextAfter, id(3));
      assert.equal(reads.length, 1);
      assert.ok(reads.pop() < 500);
    }
    await f.db
      .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
      .bind(id(1497))
      .run();
    await f.db.prepare("UPDATE game_versions SET revision=2 WHERE id=?").bind(id(1499)).run();
    for (const kind of ["like", "follow"]) {
      for (const principal of ["user:sparse", "user:dense"]) {
        const page = await f.request(
          "GET",
          `/v1/me/game-social?kind=${kind}&limit=2&after=${id(1496)}&view=cards`,
          undefined,
          { principal },
        );
        assert.equal(page.status, 200);
        assert.deepEqual(
          page.body.items.map((entry) => entry.publicationId),
          [id(1498), id(1500)],
        );
        assert.equal(page.body.nextAfter, null);
      }
    }
    // 一位作者也能超过探针界限。不能只返回索引中的前几款，特别是翻页后。
    await f.db.prepare("UPDATE games SET owner = 'author-1500' WHERE id <= ?").bind(id(300)).run();
    const tail = await f.request(
      "GET",
      `/v1/me/game-social?kind=follow&limit=2&after=${id(299)}`,
      undefined,
      { principal: "user:sparse" },
    );
    assert.deepEqual(
      tail.body.items.map((item) => item.publicationId),
      [id(300), id(1498)],
    );
    assert.equal(tail.body.nextAfter, id(1498));
    // 横向比较同一页携带真实切片后的增量，区分关系查询成本与卡片自身的加载成本。
    for (const ordinal of [0, 1, 2]) {
      await f.db
        .prepare(`INSERT INTO game_version_slices
          SELECT id, ?1, 'slice-'||?1, '爽点', '["剑"]', 'clip.mp4', 12000, '["preset.json"]', 1, 'preset.json'
          FROM game_versions WHERE id > ?2 AND id <= ?3`)
        .bind(ordinal, id(400), id(431))
        .run();
      if (ordinal === 1) continue;
      for (const kind of ["like", "follow"]) {
        const url = `https://gamewars.test/v1/me/game-social?kind=${kind}&limit=30&after=${id(400)}&view=cards`;
        const res = await worker.fetch(new Request(url, { headers: denseHeaders }), {
          ...f.env,
          DB: db,
        });
        assert.equal(res.status, 200);
        const page = await res.json();
        assert.equal(page.items.length, 30);
        assert.equal(page.nextAfter, id(430));
        assert.ok(page.items.every((item) => item.climaxSlices.length === ordinal + 1));
        assert.equal(reads.length, 1);
        const extra = reads.pop() - denseCosts[`${kind}/400/30`];
        t.diagnostic(`${kind}/${ordinal + 1} slices: +${extra} rows_read`);
        // 含下一条探针，逐版本扫描切片索引时还可能读到下一个版本的边界。
        assert.ok(extra <= 31 * (ordinal + 2), `slice reads: ${extra}`);
      }
    }
    await checkProbeOwnership(f, id);
    await checkLargeCreator(f, worker, db, reads, id, t);
  } finally {
    await f.dispose();
  }
});

// 让游戏 ID 和发布 ID 刻意不同。按关系查找时，游标必须比较发布 ID，不能过滤掉较早创建的游戏。
async function checkSmallAndLastPages(f, worker, db, reads, id, t) {
  const relocate = (from, to) =>
    f.db.prepare("UPDATE game_publications SET id=? WHERE id=?").bind(id(to), id(from)).run();
  await relocate(1192, 1501);
  const costs = {};
  for (const [name, filter, pages] of [
    [
      "spaced",
      "g.rowid % 12 = 4 AND g.rowid <= 1200",
      [
        [0, 2, [4, 16], 16, 400],
        [1481, 5, [1501], null, 300],
        [1481, 2, [1501], null, 300],
        [1500, 20, [1501], null, 20],
      ],
    ],
    // 第三项跨过原先的 50/128 探测窗口时，查到合法后继就足够；不能排序全部关注作品。
    ["near-33", "g.rowid IN (2, 3) OR g.rowid BETWEEN 33 AND 130", [[0, 2, [2, 3], 3, 250]]],
    ["edge-51", "g.rowid IN (2, 3) OR g.rowid BETWEEN 51 AND 148", [[0, 2, [2, 3], 3, 350]]],
    ["near-96", "g.rowid IN (2, 3) OR g.rowid BETWEEN 96 AND 349", [[0, 2, [2, 3], 3, 620]]],
    ["edge-129", "g.rowid IN (2, 3) OR g.rowid BETWEEN 129 AND 382", [[0, 2, [2, 3], 3, 750]]],
    [
      "two-early",
      "g.rowid IN (4, 8) OR g.rowid >= 1403",
      [
        [0, 1, [4], 4, 250],
        [0, 2, [4, 8], 8, 360],
        [2, 2, [4, 8], 8, 450],
        [8, 2, [1403, 1404], 1404, 1150],
      ],
    ],
    ["three-early", "g.rowid IN (1, 4, 8) OR g.rowid >= 1404", [[0, 3, [1, 4, 8], 8, 380]]],
  ]) {
    const principal = `user:${name}`;
    await f.db.batch([
      ...["like", "bookmark"].map((kind) =>
        f.db
          .prepare(`INSERT INTO game_reactions SELECT ?, ?, g.id FROM games g WHERE ${filter}`)
          .bind(principal, kind),
      ),
      f.db
        .prepare(`INSERT INTO game_creator_follows SELECT ?, c.id FROM game_creators c
        JOIN games g ON g.owner = c.owner WHERE ${filter}`)
        .bind(principal),
    ]);
    const headers = { authorization: `Bearer ${await f.token(principal)}` };
    for (const [after, limit, expected, next, budget] of pages) {
      for (const kind of ["like", "bookmark", "follow"]) {
        for (const view of ["summary", "cards"]) {
          const params = new URLSearchParams({ kind, limit: String(limit) });
          if (after) params.set("after", id(after));
          if (view === "cards") params.set("view", "cards");
          const res = await worker.fetch(
            new Request(`https://gamewars.test/v1/me/game-social?${params}`, { headers }),
            { ...f.env, DB: db },
          );
          assert.equal(res.status, 200);
          const page = await res.json();
          assert.deepEqual(
            page.items.map((item) => item.publicationId),
            expected.map(id),
          );
          assert.equal(page.nextAfter, next ? id(next) : null);
          assert.ok(page.items.every((item) => !("has_more" in item)));
          if (expected[0] === 1501) {
            assert.equal(page.items[0].gameId, id(1192));
            if (view === "cards") assert.equal(page.items[0].slug, "item-1192");
          }
          assert.equal(reads.length, 1);
          const rows = reads.pop();
          assert.ok(rows < budget, `${name}/${params}: ${rows}`);
          if (view === "cards") costs[`${name}/${kind}/${after}/${limit}`] = rows;
        }
      }
    }
  }
  t.diagnostic(`small/last rows_read: ${JSON.stringify(costs)}`);
  await relocate(1501, 1192);
}

// 扩大尾部稀疏库的候选上限，不能让均匀分布或只有一处缺口的关注页反而退化成全量排序。
async function checkDistributed(f, worker, db, reads, id, t, stale = false) {
  const principal = stale ? "user:one-gap" : "user:regular";
  const headers = { authorization: `Bearer ${await f.token(principal)}` };
  const filter = stale ? "g.rowid <= 256" : "g.rowid % 6 = 0";
  await f.db
    .prepare(`INSERT INTO game_creator_follows SELECT ?,c.id FROM game_creators c
      JOIN games g ON g.owner=c.owner WHERE ${filter}`)
    .bind(principal)
    .run();
  const limit = stale ? 2 : 20;
  const url = `https://gamewars.test/v1/me/game-social?kind=follow&limit=${limit}&view=cards`;
  const res = await worker.fetch(new Request(url, { headers }), { ...f.env, DB: db });
  assert.equal(res.status, 200);
  const page = await res.json();
  const expected = stale
    ? [id(1), id(3)]
    : Array.from({ length: limit }, (_, i) => id((i + 1) * 6));
  assert.deepEqual(
    page.items.map((item) => item.publicationId),
    expected,
  );
  assert.equal(page.nextAfter, expected.at(-1));
  assert.equal(reads.length, 1);
  const rows = reads.pop();
  t.diagnostic(`${principal} rows_read: ${rows}`);
  assert.ok(rows < (stale ? 400 : 900), `${principal}: ${rows}`);
}

// 第 301 项是缺口，但 302、303 足以补齐本页和探针。不能为此排序该作者的全部作品。
async function checkLargeCreator(f, worker, db, reads, id, t) {
  const headers = { authorization: `Bearer ${await f.token("user:sparse")}` };
  const url = `https://gamewars.test/v1/me/game-social?kind=follow&limit=2&after=${id(299)}&view=cards`;
  const costs = [];
  for (const last of [303, 1203]) {
    await f.db
      .prepare("UPDATE games SET owner='author-1500' WHERE id BETWEEN ? AND ?")
      .bind(id(302), id(last))
      .run();
    const res = await worker.fetch(new Request(url, { headers }), { ...f.env, DB: db });
    assert.equal(res.status, 200);
    const page = await res.json();
    assert.deepEqual(
      page.items.map((item) => item.publicationId),
      [id(300), id(302)],
    );
    assert.equal(page.nextAfter, id(302));
    assert.equal(reads.length, 1);
    costs.push(reads.pop());
  }
  t.diagnostic(`large creator rows_read: ${costs.join(", ")}`);
  assert.ok(costs[0] < 1000 && costs[1] <= costs[0] + 10, `unbounded expansion: ${costs}`);
}

async function checkEmptyCreators(f, worker, db, reads, id, t) {
  await f.db
    .prepare(`INSERT INTO game_creators (id,owner)
    SELECT printf('%032x',rowid),'empty-'||owner FROM games WHERE rowid <= 256`)
    .run();
  for (const count of [65, 255, 256]) {
    const principal = `user:empty-${count}`;
    const headers = { authorization: `Bearer ${await f.token(principal)}` };
    await f.db
      .prepare(`INSERT INTO game_creator_follows SELECT ?,id FROM game_creators
        WHERE owner LIKE 'empty-%' ORDER BY id LIMIT ?`)
      .bind(principal, count)
      .run();
    for (const active of [false, true]) {
      if (active) {
        await f.db
          .prepare(`INSERT INTO game_creator_follows SELECT ?,id FROM game_creators
          WHERE owner='author-1500'`)
          .bind(principal)
          .run();
      }
      const url = "https://gamewars.test/v1/me/game-social?kind=follow&limit=2&view=cards";
      const res = await worker.fetch(new Request(url, { headers }), { ...f.env, DB: db });
      assert.equal(res.status, 200);
      const page = await res.json();
      assert.deepEqual(
        page.items.map((item) => [item.publicationId, item.slug]),
        active ? [[id(1500), "item-1500"]] : [],
      );
      assert.equal(page.nextAfter, null);
      assert.equal(reads.length, 1);
      const rows = reads.pop();
      t.diagnostic(`empty=${count} active=${Number(active)} rows_read=${rows}`);
      assert.ok(rows < (count + Number(active) <= 256 ? 4 * count + 40 : 4900));
    }
  }
}

// 仅第 limit + 1 个位置存在缺口时，探针不能借用另一用户的关系或其他游戏的版本。
async function checkProbeOwnership(f, id) {
  const relate = (principal, start, end) =>
    f.db.batch([
      ...["like", "bookmark"].map((kind) =>
        f.db
          .prepare("INSERT INTO game_reactions SELECT ?, ?, id FROM games WHERE id BETWEEN ? AND ?")
          .bind(principal, kind, id(start), id(end)),
      ),
      f.db
        .prepare(`INSERT INTO game_creator_follows SELECT ?, c.id FROM game_creators c
      JOIN games g ON g.owner=c.owner WHERE g.id BETWEEN ? AND ?`)
        .bind(principal, id(start), id(end)),
    ]);
  async function check(principal, after, expected, next) {
    for (const kind of ["like", "bookmark", "follow"]) {
      if (principal === "user:dense" && kind === "bookmark") continue;
      for (const view of ["", "&view=cards"]) {
        const page = await f.request(
          "GET",
          `/v1/me/game-social?kind=${kind}&limit=2&after=${id(after)}${view}`,
          undefined,
          { principal },
        );
        assert.equal(page.status, 200);
        assert.deepEqual(
          page.body.items.map((item) => item.publicationId),
          expected.map(id),
        );
        assert.equal(page.body.nextAfter, next ? id(next) : null);
      }
    }
  }
  await relate("user:one", 401, 402);
  await relate("user:two", 403, 403);
  await check("user:one", 400, [401, 402], null);
  await check("user:two", 400, [403], null);
  // 达到中等库门槛后，游标前的关系、他人的有效后继和自己的不可玩后继仍不能生成 nextAfter。
  await relate("user:one", 321, 386);
  await check("user:one", 400, [401, 402], null);
  await relate("user:one", 403, 404);
  await f.db.batch([
    f.db.prepare("UPDATE game_publications SET version_id=? WHERE id=?").bind(id(410), id(403)),
    f.db.prepare("UPDATE games SET owner='absent-creator' WHERE id=?").bind(id(404)),
  ]);
  await check("user:one", 400, [401, 402], null);
  await relate("user:one", 405, 405);
  await check("user:one", 400, [401, 402], 402);
  await check("user:one", 402, [405], null);
  await check("user:dense", 402, [405, 406], 406);
  // 前 256 款活跃作品都在游标前；有界后继探测失败时仍须能找到第 1500 项。
  const principal = "user:many-games";
  await f.db
    .prepare(`INSERT INTO game_creator_follows SELECT ?,id FROM game_creators
    WHERE owner='author-1500' OR id IN (SELECT id FROM game_creators WHERE owner LIKE 'empty-%' LIMIT 64)`)
    .bind(principal)
    .run();
  for (const view of ["", "&view=cards"]) {
    const page = await f.request(
      "GET",
      `/v1/me/game-social?kind=follow&limit=2&after=${id(298)}${view}`,
      undefined,
      { principal },
    );
    assert.equal(page.status, 200);
    assert.deepEqual(
      page.body.items.map((item) => item.publicationId),
      [id(299), id(300)],
    );
    assert.equal(page.body.nextAfter, id(300));
  }
}
