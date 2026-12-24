import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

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
