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
const format = { "X-GameWars-Manifest-Format": "tuples-v1" };
const delta = "X-GameWars-Card-Delta";
const base = "X-GameWars-Card-Base";
const next = "X-GameWars-Feed-ETag";
const hints = "X-GameWars-Known-Manifests";
const pair = (g) => `${g.pubId}:${g.verId}`;
const ref = (slot, g) => [slot, g.pubId, g.verId, 64];
const headers = (tag, games) => ({
  ...format,
  [delta]: "refs-v1",
  [hints]: games.map(pair).join(","),
  "If-None-Match": tag,
});

async function seed(f, slug) {
  const game = await seedPublishedWithHtml(f, { slug, html: "abcd" });
  await f.db.batch([
    f.db
      .prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<63)
      INSERT INTO game_version_files (version_id, path, sha256, size, content_type)
      SELECT ?, 'a/'||n||'.bin', ?, 4, 'application/octet-stream' FROM seq`)
      .bind(game.verId, game.sha),
    f.db
      .prepare("UPDATE game_versions SET file_count=64,total_bytes=256 WHERE id=?")
      .bind(game.verId),
    f.db
      .prepare(
        `INSERT INTO game_version_slices VALUES (?,0,'s','挑战','[]','c.mp4',12000,'["a/1.bin"]',4,'p.json')`,
      )
      .bind(game.verId),
  ]);
  return game;
}

function restore(previous, page) {
  const lookup = (pub) => previous.items.find((i) => i.publicationId === pub);
  for (const item of page.items) {
    if (!item.filesUnchanged) continue;
    assert.equal(item.files, undefined);
    delete item.filesUnchanged;
    item.files = lookup(item.publicationId).files;
  }
  for (const [slot, pub, version, count] of page.reusedCards) {
    const old = lookup(pub);
    assert.equal(version, old.versionId);
    assert.equal(count, old.files.length);
    page.items.splice(slot, 0, old);
  }
  delete page.reusedCards;
  return page;
}

test("卡片复用绑定前一版完整强标签；同版本的标题、启动路径和切片仍按 D1 更新", async () => {
  const f = await fixture();
  try {
    const games = [];
    for (const slug of ["refs-a", "refs-b", "refs-c", "refs-d"]) games.push(await seed(f, slug));
    const [a, b, c, d] = games.sort((x, y) => x.pubId.localeCompare(y.pubId));
    const worker = await hostWorker();
    const env = { ...f.env, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const get = (h) => worker.fetch(new Request(url, { headers: h }), env);
    const initial = await get(format);
    const tag = initial.headers.get("ETag");
    const original = await initial.json();
    const request = headers(tag, games);
    await f.db.batch([
      f.db.prepare("UPDATE game_versions SET title='新作' WHERE id=?").bind(a.verId),
      f.db
        .prepare(`UPDATE game_versions SET boot_files_json='["a/2.bin"]' WHERE id=?`)
        .bind(b.verId),
      f.db
        .prepare(
          `UPDATE game_version_slices SET preload_files_json='["a/3.bin"]' WHERE version_id=?`,
        )
        .bind(d.verId),
    ]);
    const response = await get(request);
    assert.equal(response.headers.get(base), tag);
    assert.equal(response.headers.get("ETag"), null);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.match(response.headers.get("Vary"), /X-GameWars-Card-Delta/i);
    const page = await response.json();
    assert.deepEqual(page.reusedCards, [ref(2, c)]);
    assert.ok(page.items.every((item) => item.filesUnchanged));
    assert.equal(page.items[0].title, "新作");
    assert.deepEqual(page.items[1].bootFiles, ["a/2.bin"]);
    assert.deepEqual(page.items[2].climaxSlices[0].preloadFiles, ["a/3.bin"]);
    const fresh = await get(format);
    const current = fresh.headers.get("ETag");
    assert.equal(response.headers.get(next), current);
    assert.notEqual(current, tag);
    assert.deepEqual(restore(original, page), await fresh.json());
    const unchanged = await get(headers(current, games));
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers.get(base), null);
    assert.equal(await unchanged.text(), "");
    for (const override of [
      { [delta]: "refs-v2" },
      { "If-None-Match": `W/${tag}` },
      { "If-None-Match": `${tag}, "other"` },
      { "If-None-Match": '"stale"' },
      { [hints]: `${c.pubId}:${a.verId}` },
    ]) {
      const fallback = await get({ ...request, ...override });
      assert.equal(fallback.headers.get(base), null);
      const body = await fallback.json();
      assert.equal(body.reusedCards, undefined);
      assert.equal(body.items.length, games.length);
    }
    // 下架后旧页只能复用清单，前一页则可以是没有任何新增卡片的增量。
    await f.db
      .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
      .bind(a.pubId)
      .run();
    // 旧客户端先拿到新页的对象表示，不能丢掉上个元组页的证明，也不能向它发引用。
    const legacy = await get({});
    assert.equal(legacy.headers.get(base), null);
    assert.ok((await legacy.json()).items.every((i) => i.files[0].path));
    const removed = await get(headers(current, games));
    const refs = await removed.json();
    assert.deepEqual(refs.items, []);
    assert.deepEqual(refs.reusedCards, [ref(0, b), ref(1, c), ref(2, d)]);
    const stale = await get(request);
    assert.equal(stale.headers.get(base), null);
    assert.deepEqual(
      (await stale.json()).items.map((i) => i.publicationId),
      [b.pubId, c.pubId, d.pubId],
    );
    for (const bad of [pair(b).replace(":", "-"), `${pair(b)},${pair(b)}`, `${pair(b)}:`]) {
      const invalid = await get({
        ...request,
        [hints]: bad,
        "If-None-Match": removed.headers.get(next),
      });
      assert.equal(invalid.status, 400);
    }
  } finally {
    await f.dispose();
  }
});

test("首屏单飞和边缘 HIT 只共享完整页；不同提示各自裁剪，冷实例没有旧页证明时回退", async () => {
  const f = await fixture();
  try {
    const games = [await seed(f, "mix-a"), await seed(f, "mix-b")];
    const worker = await hostWorker();
    const { db, stats } = wrapDb(f.db);
    const env = { ...f.env, PUBLIC_EDGE_CACHE_SECONDS: "60", DB: db };
    const { ctx, drain } = makeExecCtx();
    const get = (h, config = env) => worker.fetch(new Request(url, { headers: h }), config, ctx);
    const first = await get(format, { ...env, PUBLIC_EDGE_CACHE_SECONDS: "0" });
    const tag = first.headers.get("ETag");
    const original = await first.json();
    const added = await seed(f, "mix-c");
    const edge = makeMemoryEdgeCache();
    await withMockCaches(edge.cache, async () => {
      const request = headers(tag, games);
      const legacy = { ...request };
      delete legacy[delta];
      const [mixed, oldClient, full] = await Promise.all([get(request), get(legacy), get(format)]);
      assert.equal(await drain(), 0);
      assert.equal(stats.prepareSql.filter((s) => s.includes(" AS files_json")).length, 2);
      assert.deepEqual(edge.stats(), { puts: 1, size: 1 });
      const current = await full.json();
      assert.equal(current.reusedCards, undefined);
      assert.ok(current.items.every((i) => i.files.length === 64));
      assert.equal(mixed.headers.get(base), tag);
      assert.equal(mixed.headers.get(next), full.headers.get("ETag"));
      const body = await mixed.json();
      assert.equal(body.reusedCards.length, 2);
      assert.deepEqual(
        body.items.map((i) => i.publicationId),
        [added.pubId],
      );
      assert.deepEqual(restore(original, body), current);
      assert.equal(oldClient.headers.get(base), null);
      assert.equal((await oldClient.json()).items.filter((i) => i.filesUnchanged).length, 2);
      const one = await get(headers(tag, [games[1]]));
      assert.equal(one.headers.get("X-Traffic-Cache"), "HIT");
      const partial = await one.json();
      assert.equal(partial.reusedCards.length, 1);
      assert.equal(partial.reusedCards[0][1], games[1].pubId);
      assert.deepEqual(restore(original, partial), current);
      const cold = await get(request, { ...env, DB: wrapDb(f.db).db });
      assert.equal(cold.headers.get("X-Traffic-Cache"), "HIT");
      assert.equal(cold.headers.get(base), null);
      assert.equal((await cold.json()).items.length, 3);
      assert.deepEqual(await (await get(format)).json(), current);
      assert.deepEqual(edge.stats(), { puts: 1, size: 1 });
    });
  } finally {
    await f.dispose();
  }
});
