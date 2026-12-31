import assert from "node:assert/strict";
import test from "node:test";
import { id, seedLarge } from "./feed-cost-fixture.mjs";
import { fixture } from "./fixture.mjs";
import { afterPublicationChecks, wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("详情复核后复用对象卡或对象标签，不借元组正文、不跳过可见性查询", async () => {
  const f = await fixture();
  const digest = crypto.subtle.digest;
  try {
    await seedLarge(f.db);
    const worker = await hostWorker();
    const url = "https://gamewars.test/v1/games/feed";
    let hashes = 0;
    crypto.subtle.digest = function (algorithm, data) {
      if (data.byteLength > 32000) hashes++;
      return digest.call(this, algorithm, data);
    };
    for (const tuples of [false, true]) {
      const { db, stats } = wrapDb(f.db);
      const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
      const detail = `${url}/${id(tuples ? 20 : 19)}`;
      const get = (path, headers = {}) => worker.fetch(new Request(path, { headers }), env);
      const cold = await get(detail);
      const expected = await cold.text();
      const tag = cold.headers.get("etag");
      const headers = { "If-None-Match": tag };
      await (
        await get(`${url}?limit=20`, tuples ? { "X-GameWars-Manifest-Format": "tuples-v1" } : {})
      ).text();
      const hot = await get(detail);
      assert.equal(await hot.text(), expected);
      assert.equal(hot.headers.get("etag"), tag);
      hashes = 0;
      stats.prepareSql.length = 0;
      const check304 = async () => {
        const validated = await get(detail, { "If-None-Match": `"other,tag", W/${tag}` });
        assert.equal(validated.status, 304);
        assert.equal(await validated.text(), "");
        assert.equal(validated.headers.get("etag"), tag);
        assert.equal(validated.headers.get("cache-control"), hot.headers.get("cache-control"));
        assert.equal(validated.headers.get("x-content-type-options"), "nosniff");
        assert.equal(validated.headers.has("content-type"), false);
        assert.equal(validated.headers.has("content-length"), false);
      };
      await check304();
      assert.equal(hashes, 0);
      assert.ok(stats.prepareSql.some((sql) => sql.includes("FROM game_publications p")));
      assert.equal(await (await get(detail)).text(), expected);
      assert.equal(hashes, tuples ? 1 : 0);
      hashes = 0;
      stats.prepareSql.length = 0;
      const repeated = await get(detail);
      assert.equal(await repeated.text(), expected);
      assert.equal(repeated.headers.get("etag"), tag);
      await check304();
      assert.equal(hashes, 0, "再次输出同一详情不重算摘要");
      assert.ok(stats.prepareSql.some((sql) => sql.includes("FROM game_publications p")));
      assert.equal((await (await get(`${detail}?view=cards`, headers)).json()).files, undefined);
      const version = JSON.parse(expected).versionId;
      await f.db.prepare("UPDATE game_versions SET title='新标题' WHERE id=?").bind(version).run();
      const changed = await get(detail, headers);
      assert.equal(changed.status, 200);
      assert.notEqual(changed.headers.get("etag"), tag);
      assert.equal((await changed.json()).title, "新标题");
      await f.db
        .prepare("UPDATE game_versions SET revision=revision+1 WHERE id=?")
        .bind(version)
        .run();
      assert.equal((await get(detail, headers)).status, 404);
    }
  } finally {
    crypto.subtle.digest = digest;
    await f.dispose();
  }
});

test("并发详情只合并相同卡片的编码，每个请求仍独立复核且可从失败恢复", {
  timeout: 30000,
}, async () => {
  const f = await fixture({ identity: false });
  const digest = crypto.subtle.digest;
  try {
    await seedLarge(f.db);
    const worker = await hostWorker();
    const url = "https://gamewars.test/v1/games/feed";
    for (const tuples of [true, false]) {
      let release;
      const checked = new Promise((resolve) => {
        release = resolve;
      });
      const barrier = afterPublicationChecks(f.db, 8, release);
      const db = {
        prepare: (sql) => (sql.includes("WHERE p.id = ?") ? barrier : f.db).prepare(sql),
      };
      const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
      const get = (n) => worker.fetch(new Request(`${url}/${id(n)}`), env);
      const headers = tuples ? { "X-GameWars-Manifest-Format": "tuples-v1" } : {};
      const page = await worker.fetch(new Request(`${url}?limit=20`, { headers }), env);
      await page.arrayBuffer();
      let hashes = 0;
      let fail = false;
      crypto.subtle.digest = async function (algorithm, data) {
        if (data.byteLength > 32000) {
          hashes++;
          await checked;
          if (fail) throw new Error("detail digest unavailable");
        }
        return digest.call(this, algorithm, data);
      };
      const replies = await Promise.all(Array.from({ length: 8 }, (_, i) => get(1 + (i % 2))));
      assert.equal(barrier.checks, 8);
      assert.equal(hashes, 2);
      for (const [i, res] of replies.entries()) {
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("etag"), replies[i % 2].headers.get("etag"));
        const card = await res.json();
        assert.equal(card.publicationId, id(1 + (i % 2)));
        assert.equal(card.files[0].path, "0.bin");
      }
      fail = true;
      const failed = await get(3);
      assert.equal(failed.status, 503);
      assert.deepEqual(await failed.json(), { error: "SERVICE_UNAVAILABLE" });
      fail = false;
      assert.equal((await (await get(3)).json()).publicationId, id(3));
      assert.equal(hashes, 4);
      crypto.subtle.digest = digest;
    }
  } finally {
    crypto.subtle.digest = digest;
    await f.dispose();
  }
});

test("元组页只保留一份重复访问的大卡详情，超预算和换页不保留", async () => {
  const f = await fixture({ identity: false });
  const digest = crypto.subtle.digest;
  try {
    await seedLarge(f.db);
    await f.db
      .prepare(
        "UPDATE game_version_files SET path=? || path WHERE version_id=? AND path <> '0.bin'",
      )
      .bind("assets/long-directory-for-test/", id(3))
      .run();
    const worker = await hostWorker();
    const env = { ...f.env, DB: wrapDb(f.db).db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const url = "https://gamewars.test/v1/games/feed";
    const get = (path, headers = {}) => worker.fetch(new Request(url + path, { headers }), env);
    const prime = async () => {
      const res = await get("?limit=20", { "X-GameWars-Manifest-Format": "tuples-v1" });
      assert.equal(res.status, 200);
      await res.arrayBuffer();
    };
    let hashes = 0;
    crypto.subtle.digest = function (algorithm, data) {
      if (data.byteLength > 32000) hashes++;
      return digest.call(this, algorithm, data);
    };
    const read = async (n, count) => {
      hashes = 0;
      const res = await get(`/${id(n)}`);
      const body = await res.text();
      assert.equal(Buffer.byteLength(body) > 65536, n === 3);
      const item = JSON.parse(body);
      assert.equal(item.publicationId, id(n));
      assert.equal(item.files[0].path, "0.bin");
      assert.equal(hashes, count);
    };
    await prime();
    await read(1, 1);
    await read(1, 1);
    await read(2, 1);
    await read(1, 0);
    await read(2, 1);
    await read(2, 0);
    await read(1, 1);
    for (let i = 0; i < 3; i++) await read(3, 1);
    await read(1, 0);
    await f.db.prepare("UPDATE game_versions SET title='换页' WHERE id=?").bind(id(2)).run();
    await prime();
    await read(1, 1);
  } finally {
    crypto.subtle.digest = digest;
    await f.dispose();
  }
});
