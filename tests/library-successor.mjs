import assert from "node:assert/strict";

// 第 301 项是缺口，但 302、303 足以补齐本页和探针。不能为此排序该作者的全部作品。
export async function checkLargeCreator(f, worker, db, reads, id, t) {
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
  assert.ok(
    costs.every((rows) => rows < 60) && costs[1] <= costs[0] + 10,
    `unbounded expansion: ${costs}`,
  );
}

// 复用 1500 款游戏的互动库夹具。将唯一有效后继放在关系索引末端，发布顺序则可远可近。
export async function checkSuccessorOrder(f, worker, db, reads, id, t) {
  const update = (sql, ...args) =>
    f.db
      .prepare(sql)
      .bind(...args)
      .run();
  const relocate = (from, to) => update("UPDATE game_publications SET id=? WHERE id=?", to, from);
  for (const kind of ["follow", "like"]) {
    const principal = `user:last-key-${kind}`;
    const follow = kind === "follow";
    const end = id(follow ? 553 : 425);
    const from = `FROM games g JOIN game_creators c ON c.owner=g.owner`;
    const filter = "g.id BETWEEN ? AND ?";
    const range = [id(300), end];
    const last = await f.db
      .prepare(
        `SELECT g.id ${from} WHERE ${filter} ORDER BY ${follow ? "c.id" : "g.id"} DESC LIMIT 1`,
      )
      .bind(...range)
      .first("id");
    const insert = follow
      ? "INSERT INTO game_creator_follows SELECT ?, c.id"
      : "INSERT INTO game_reactions SELECT ?, 'like', g.id";
    await update(
      `${insert} ${from} WHERE g.id IN (?, ?) OR ${filter}`,
      principal,
      id(2),
      id(3),
      ...range,
    );
    const revision = (value) =>
      update("UPDATE game_versions SET revision=? WHERE id BETWEEN ? AND ?", value, ...range);
    await revision(2);
    const headers = { authorization: `Bearer ${await f.token(principal)}` };
    const url = `https://gamewars.test/v1/me/game-social?kind=${kind}&limit=2&view=cards`;
    const check = async (label, next, budget) => {
      const res = await worker.fetch(new Request(url, { headers }), { ...f.env, DB: db });
      assert.equal(res.status, 200);
      const page = await res.json();
      assert.deepEqual(
        page.items.map((item) => item.publicationId),
        [id(2), id(3)],
      );
      assert.equal(page.nextAfter, next);
      assert.equal(reads.length, 1);
      const rows = reads.pop();
      t.diagnostic(`last-key/${kind}/${label} rows_read: ${rows}`);
      assert.ok(rows < budget, `${kind}/${label}: ${rows}`);
    };
    await check("stale", null, follow ? 2800 : 970);
    await update("UPDATE game_versions SET revision=1 WHERE id=?", last);
    await check("far", id(3), follow ? 2800 : 970);
    await relocate(id(33), id(1502));
    await relocate(last, id(33));
    await check("near", id(3), follow ? 460 : 250);
    await relocate(id(33), last);
    await relocate(id(1502), id(33));
    await revision(1);
  }
}
