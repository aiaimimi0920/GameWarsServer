import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { makeExecCtx, makeMemoryEdgeCache, withMockCaches } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("公开作者作品页按作者规模定位，稀疏作者不扫全站，密集作者不展开全部作品", async (t) => {
  const f = await fixture();
  try {
    await f.db.batch(
      [
        `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1500)
       INSERT INTO games SELECT printf('00000000-0000-4000-8000-%012d',n),
         CASE WHEN n>1497 THEN 'small' ELSE 'large' END,
         'item-'||n, '作品'||n, '', 'landscape', '[]', 'active', 1, 1, 1 FROM seq`,
        `INSERT INTO game_creators (id,owner) VALUES (printf('%032d',1),'small'),
         (printf('%032d',2),'large'),(printf('%032d',3),'empty')`,
        `INSERT INTO game_versions (id,game_id,label,game_revision,title,summary,orientation,controls_json,
         entry_path,total_bytes,file_count,boot_files_json,manifest_json,state,revision,created_at,updated_at)
       SELECT id,id,'v1',1,title,summary,orientation,controls_json,'index.html',1,1,'[]','{}','approved',1,1,1 FROM games`,
        `INSERT INTO game_publications SELECT id,id,id,1,'published',1,1,1 FROM games`,
        `UPDATE game_publications SET state='unlisted' WHERE id='${id(2)}'`,
        `UPDATE games SET revision=2 WHERE id='${id(3)}'`,
      ].map((sql) => f.db.prepare(sql)),
    );
    const worker = await hostWorker();
    const costs = {};
    let current;
    const db = {
      prepare: (sql) => f.db.prepare(sql),
      async batch(statements) {
        const results = await f.db.batch(statements);
        assert.equal(results.length, 2);
        assert.ok(!(current in costs));
        costs[current] = results.reduce((sum, r) => sum + r.meta.rows_read, 0);
        return results;
      },
    };
    for (const [creator, after, expected, more, limit = 2] of [
      [1, 0, [1498, 1499], true],
      [1, 1499, [1500], false],
      [3, 0, [], false],
      [2, 0, [1, 4], true],
      [2, 800, [801, 802], true],
      [2, 1495, [1496, 1497], false],
      [1, 0, [1498, 1499, 1500], false, 20],
      [2, 800, Array.from({ length: 20 }, (_, i) => 801 + i), true, 20],
      [2, 0, [1, ...Array.from({ length: 19 }, (_, i) => i + 4)], true, 20],
      [2, 1494, [1495, 1496, 1497], false, 20],
    ]) {
      current = `${creator}/${after}/${limit}`;
      const url = `https://gamewars.test/v1/games/creators/${String(creator).padStart(32, "0")}?limit=${limit}${after ? `&after=${id(after)}` : ""}`;
      const response = await worker.fetch(new Request(url), { ...f.env, DB: db });
      assert.equal(response.status, 200);
      const page = await response.json();
      assert.deepEqual(
        page.items.map((item) => item.publicationId),
        expected.map(id),
      );
      assert.equal(page.nextAfter, more ? id(expected.at(-1)) : null);
    }
    // 前两条都是同一作者，但第三条在全站末尾，不能误判为密集页。
    await f.db
      .prepare(`UPDATE games SET owner='small' WHERE id IN (?, ?)`)
      .bind(id(4), id(5))
      .run();
    current = "mixed";
    const mixed = await worker.fetch(
      new Request(
        `https://gamewars.test/v1/games/creators/${"1".padStart(32, "0")}?limit=2&after=${id(3)}`,
      ),
      { ...f.env, DB: db },
    );
    assert.equal((await mixed.json()).nextAfter, id(5));
    await f.db
      .prepare(`UPDATE games SET owner='large' WHERE id IN (?, ?)`)
      .bind(id(4), id(5))
      .run();
    t.diagnostic(`creator rows_read: ${JSON.stringify(costs)}`);
    assert.equal(Object.keys(costs).length, 11);
    for (const [key, rows] of Object.entries(costs)) {
      const budget = key === "2/800/20" ? 85 : key === "2/0/20" ? 93 : 50;
      assert.ok(rows < budget, `${key}: ${rows}`);
    }
    // 小作者的作品集中在全站末尾；首条已不匹配，不再为小页和默认页展开多余探针。
    assert.ok(costs["1/0/2"] < 31 && costs["1/0/20"] < 31);
    assert.ok(costs["2/0/2"] <= 32 && costs["2/1495/2"] <= 31);
    // 不能按 game_id 排序、返回过期快照，或把第 33 款当成作者的最后一款。
    await f.db.batch(
      [
        `UPDATE game_publications SET id='${id(1600)}' WHERE id='${id(1498)}'`,
        `UPDATE game_publications SET version_revision=2 WHERE id='${id(1499)}'`,
        `UPDATE games SET owner='middle' WHERE id BETWEEN '${id(501)}' AND '${id(533)}'`,
        `INSERT INTO game_creators (id,owner) VALUES (printf('%032d',4),'middle')`,
      ].map((sql) => f.db.prepare(sql)),
    );
    const base = "https://gamewars.test/v1/games/creators/";
    const get = async (n, query = "") => {
      const response = await worker.fetch(
        new Request(base + String(n).padStart(32, "0") + query),
        f.env,
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    const page = await get(1);
    assert.deepEqual(
      page.items.map((item) => [item.publicationId, item.title]),
      [
        [id(1500), "作品1500"],
        [id(1600), "作品1498"],
      ],
    );
    assert.equal(page.nextAfter, null);
    assert.equal((await get(4)).nextAfter, id(520));
    assert.equal((await get(4, `?after=${id(520)}`)).items.length, 13);
    await f.db.prepare(`UPDATE games SET state='closed' WHERE id=?`).bind(id(533)).run();
    assert.equal((await get(4, `?after=${id(520)}`)).items.length, 12);
  } finally {
    await f.dispose();
  }
});

test("作者页校验后共享等价查询的缓存，游标、页长和作者仍隔离", async () => {
  const f = await fixture();
  try {
    await f.db
      .prepare(
        `INSERT INTO game_creators (id,owner) VALUES (printf('%032d',1),'a'),(printf('%032d',2),'b')`,
      )
      .run();
    const worker = await hostWorker();
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    const env = { ...f.env, PUBLIC_EDGE_CACHE_SECONDS: "60" };
    const read = (query, init, author = 1) =>
      worker.fetch(
        new Request(
          `https://gamewars.test/v1/games/creators/${String(author).padStart(32, "0")}${query}`,
          init,
        ),
        env,
        ctx,
      );
    await withMockCaches(edge.cache, async () => {
      const first = await read("?limit=20");
      assert.equal(first.headers.get("X-Traffic-Cache"), "MISS");
      const etag = first.headers.get("ETag");
      await first.json();
      assert.equal(await drain(), 0);
      const cached = await read("", { method: "HEAD", headers: { "If-None-Match": etag } });
      assert.equal(cached.status, 304);
      assert.equal(cached.headers.get("X-Traffic-Cache"), "HIT");
      assert.equal((await read("?limit=20&limit=20")).status, 400);
      assert.equal((await read("?view=cards")).status, 400);
      assert.equal((await read("?after=&limit=20")).headers.get("X-Traffic-Cache"), "HIT");
      for (const [query, author] of [
        [`?limit=2&after=${id(2)}`, 1],
        ["?limit=2", 1],
        ["", 2],
      ]) {
        assert.equal((await read(query, undefined, author)).headers.get("X-Traffic-Cache"), "MISS");
      }
      assert.equal(await drain(), 0);
      assert.equal((await read(`?after=${id(2)}&limit=2`)).headers.get("X-Traffic-Cache"), "HIT");
      assert.deepEqual(edge.stats(), { puts: 4, size: 4 });
    });
  } finally {
    await f.dispose();
  }
});
