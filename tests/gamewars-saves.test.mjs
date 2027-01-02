import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("删档只清理实际删掉的对象，成功不单独预读版本", async (t) => {
  const f = await fixture();
  try {
    const game = await f.request("POST", "/v1/games", {
      slug: "delete-cost",
      title: "删档开销",
      summary: "版本保护",
      orientation: "landscape",
      controls: ["touch"],
    });
    assert.equal(game.status, 201);
    const path = `/v1/me/games/${game.body.id}/saves/progress`;
    const save = (principal, expectedRevision, data) =>
      f.request("PUT", path, { expectedRevision, data }, { principal });
    assert.equal((await save("user:bob", 0, 42)).status, 200);
    assert.equal((await save("user:alice", 0, 1)).status, 200);
    assert.equal((await save("user:alice", 1, 2)).status, 200);
    const token = await f.token();
    const worker = await hostWorker();
    const { db, stats } = wrapDb(f.db);
    const keys = [];
    const remove = async (query, status, body) => {
      stats.prepareSql.length = 0;
      const response = await worker.fetch(
        new Request(`https://gamewars.test${path}${query}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}` },
        }),
        {
          ...f.env,
          DB: db,
          OBJECTS: {
            delete(key) {
              keys.push(key);
              return f.bucket.delete(key);
            },
          },
        },
      );
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), body);
      return stats.prepareSql.filter((sql) => sql.includes("game_saves")).length;
    };
    const conflict = (currentRevision) => ({ error: "SAVE_REVISION_CONFLICT", currentRevision });
    const deleted = (deletedRevision) => ({ slot: "progress", deleted: true, deletedRevision });
    const stale = await remove("?expectedRevision=1", 409, conflict(2));
    assert.equal(keys.length, 0);
    const cas = await remove("?expectedRevision=2", 200, deleted(2));
    await remove("?expectedRevision=2", 409, conflict(0));
    assert.equal(keys.length, 1);
    assert.equal((await save("user:alice", 0, 3)).status, 200);
    const plain = await remove("", 200, deleted(1));
    const missing = await remove("", 200, { slot: "progress", deleted: false });
    assert.equal(new Set(keys).size, 2);
    assert.equal(keys.length, 2);
    assert.equal((await f.bucket.list({ prefix: "game-saves/" })).objects.length, 1);
    assert.equal(
      (await f.request("GET", path, undefined, { principal: "user:bob" })).body.data,
      42,
    );
    t.diagnostic(`delete statements: cas=${cas} plain=${plain} missing=${missing} stale=${stale}`);
    assert.deepEqual([cas, plain, missing], [1, 1, 1]);
  } finally {
    await f.dispose();
  }
});

test("已同步存档按账号、槽位、版本和摘要协商，命中不读取 R2", async () => {
  const f = await fixture();
  try {
    const game = await f.request("POST", "/v1/games", {
      slug: "conditional-save",
      title: "条件读档",
      summary: "跨端刷新",
      orientation: "landscape",
      controls: ["touch"],
    });
    assert.equal(game.status, 201);
    const path = `/v1/me/games/${game.body.id}/saves/progress`;
    const data = { progress: "z".repeat(500000) };
    const ack = await f.request("PUT", path, { expectedRevision: 0, data });
    assert.equal(ack.status, 200);
    const hint = `1:${ack.body.sha256}`;
    const headers = { "X-GameWars-Known-Save": hint };
    const token = await f.token();
    const worker = await hostWorker();
    const { db, stats } = wrapDb(f.db);
    let reads = 0;
    const env = {
      ...f.env,
      DB: db,
      OBJECTS: {
        get(...args) {
          reads++;
          return f.bucket.get(...args);
        },
      },
    };
    const get = (known) =>
      worker.fetch(
        new Request(`https://gamewars.test${path}`, {
          headers: { authorization: `Bearer ${token}`, "X-GameWars-Known-Save": known },
        }),
        env,
      );
    const view = `${path}?view=revision`;
    const baseline = await worker.fetch(
      new Request(`https://gamewars.test${view}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      env,
    );
    assert.equal(baseline.status, 200);
    assert.equal(baseline.headers.get("cache-control"), "no-store");
    assert.deepEqual(await baseline.json(), { slot: "progress", revision: 1 });
    assert.equal(reads, 0);
    assert.equal(stats.prepareSql.length, 1);
    stats.prepareSql.length = 0;
    assert.equal((await f.request("GET", view, undefined, { token: null })).status, 401);
    assert.equal((await f.request("GET", view, undefined, { headers })).status, 400);
    const other = await f.request("GET", view, undefined, { principal: "user:bob" });
    assert.deepEqual(other.body, { slot: "progress", revision: 0 });
    const hit = await get(hint);
    assert.equal(hit.status, 204);
    assert.equal(hit.body, null);
    assert.equal(hit.headers.get("cache-control"), "private, no-store");
    assert.equal(stats.prepareSql.filter((sql) => sql.includes("FROM game_saves")).length, 1);
    assert.equal(reads, 0);
    for (const bad of [
      "",
      `0:${ack.body.sha256}`,
      `9007199254740992:${ack.body.sha256}`,
      `${hint},${hint}`,
      "1:bad",
    ]) {
      const result = await get(bad);
      assert.equal(result.status, 400);
      assert.equal((await result.json()).error, "INVALID_SAVE_HINT");
    }
    assert.equal(reads, 0);
    for (const miss of [`2:${ack.body.sha256}`, `1:${"0".repeat(64)}`]) {
      const result = await get(miss);
      assert.equal(result.status, 200);
      assert.deepEqual((await result.json()).data, data);
    }
    assert.equal(reads, 2);
    assert.equal((await f.request("GET", path, undefined, { headers })).status, 204);
    assert.equal((await f.request("GET", path, undefined, { headers, token: null })).status, 401);
    for (const [route, principal] of [
      [path, "user:bob"],
      [`${path}2`, "user:alice"],
    ]) {
      const absent = await f.request("GET", route, undefined, { headers, principal });
      assert.equal(absent.status, 200);
      assert.equal(absent.body.revision, 0);
    }
    const next = await f.request("PUT", path, { expectedRevision: 1, data: { score: 42 } });
    assert.equal(next.status, 200);
    const changed = await f.request("GET", path, undefined, { headers });
    assert.equal(changed.body.revision, 2);
    assert.deepEqual(changed.body.data, { score: 42 });
  } finally {
    await f.dispose();
  }
});

test("跨五端 CAS 云存档读写、冲突拦截与并发写保护唯一赢家 R2 对象", {
  timeout: 15000,
}, async () => {
  const f = await fixture();
  try {
    const game = await f.request("POST", "/v1/games", {
      slug: "concurrent-save",
      title: "并发存档测试",
      summary: "跨五端 CAS 同步",
      orientation: "landscape",
      controls: ["touch"],
    });
    assert.equal(game.status, 201);
    const savePath = `/v1/me/games/${game.body.id}/saves/checkpoint`;

    const initial = await f.request("GET", savePath);
    assert.equal(initial.status, 200);
    assert.equal(initial.body.revision, 0);
    assert.equal(initial.body.data, null);

    const token = await f.token();
    const worker = await hostWorker();
    const keys = [];
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(resolve, 3000);
    const { db, stats } = wrapDb(f.db);
    const env = {
      ...f.env,
      DB: db,
      OBJECTS: {
        async put(key, bytes, options) {
          const result = await f.bucket.put(key, bytes, options);
          keys.push(key);
          if (keys.length === 2) resolve();
          await promise;
          return result;
        },
        delete: (...args) => f.bucket.delete(...args),
      },
    };

    const values = [{ score: 101 }, { score: 202 }];
    let responses;
    try {
      responses = await Promise.all(
        values.map((data) =>
          worker.fetch(
            new Request(`https://gamewars.test${savePath}`, {
              method: "PUT",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: JSON.stringify({ expectedRevision: 0, clientPlatform: "android", data }),
            }),
            env,
          ),
        ),
      );
    } finally {
      clearTimeout(timer);
    }

    assert.equal(new Set(keys).size, 2);
    const reads = stats.prepareSql.filter(
      (sql) => /^SELECT/i.test(sql) && /FROM games |FROM game_saves/i.test(sql),
    );
    assert.equal(reads.filter((sql) => /LEFT JOIN game_saves/i.test(sql)).length, 2);
    assert.equal(reads.length, 3, "两次写入各一次预检，冲突方才回读当前版本");
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
    const winner = responses.findIndex((r) => r.status === 200);
    const ack = await responses[winner].json();

    const read = await f.request("GET", savePath);
    assert.equal(read.status, 200);
    assert.equal(read.body.revision, 1);
    assert.equal(read.body.sha256, ack.sha256);
    assert.deepEqual(read.body.data, values[winner]);
    assert.equal((await f.bucket.list({ prefix: "game-saves/" })).objects.length, 1);

    // 移动端弱网携带 Idempotency-Key 重试已成功落库的相同存档载荷时，零额外 R2 写入幂等返回 200；不同载荷仍严格 409
    const idemRetrySame = await f.request(
      "PUT",
      savePath,
      {
        expectedRevision: 0,
        clientPlatform: "android",
        data: values[winner],
      },
      { headers: { "idempotency-key": "save-0-network-retry" } },
    );
    assert.equal(idemRetrySame.status, 200);
    assert.equal(idemRetrySame.body.revision, 1);
    assert.equal(idemRetrySame.body.sha256, ack.sha256);
    assert.equal((await f.bucket.list({ prefix: "game-saves/" })).objects.length, 1);

    const idemRetryDifferent = await f.request(
      "PUT",
      savePath,
      {
        expectedRevision: 0,
        clientPlatform: "android",
        data: { score: 999 },
      },
      { headers: { "idempotency-key": "save-0-different-payload" } },
    );
    assert.equal(idemRetryDifferent.status, 409);
    assert.equal(idemRetryDifferent.body.error, "SAVE_REVISION_CONFLICT");

    // 后续以旧 revision 写入返回 409 SAVE_REVISION_CONFLICT
    const stale = await f.request("PUT", savePath, {
      expectedRevision: 0,
      clientPlatform: "pc",
      data: { score: 999 },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, "SAVE_REVISION_CONFLICT");
    assert.equal(stale.body.currentRevision, 1);

    // CAS 删除存档槽：旧 expectedRevision 返回 409，匹配 revision 删除 D1 行并清理 R2 对象
    const staleDel = await f.request("DELETE", `${savePath}?expectedRevision=9`);
    assert.equal(staleDel.status, 409);
    assert.equal(staleDel.body.error, "SAVE_REVISION_CONFLICT");
    assert.equal(staleDel.body.currentRevision, 1);

    const deleted = await f.request("DELETE", `${savePath}?expectedRevision=1`);
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.deleted, true);
    assert.equal(deleted.body.deletedRevision, 1);
    assert.equal((await f.bucket.list({ prefix: "game-saves/" })).objects.length, 0);

    const afterDel = await f.request("GET", savePath);
    assert.equal(afterDel.status, 200);
    assert.equal(afterDel.body.revision, 0);
    assert.equal(afterDel.body.data, null);

    const repeatDel = await f.request("DELETE", savePath);
    assert.equal(repeatDel.status, 200);
    assert.equal(repeatDel.body.deleted, false);

    const absent = await f.request(
      "PUT",
      "/v1/me/games/00000000-0000-4000-8000-000000000001/saves/checkpoint",
      {
        expectedRevision: 0,
        clientPlatform: "web",
        data: { score: 1 },
      },
    );
    assert.equal(absent.status, 404);
    assert.equal((await f.bucket.list({ prefix: "game-saves/" })).objects.length, 0);
  } finally {
    await f.dispose();
  }
});
