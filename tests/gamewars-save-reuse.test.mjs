import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

async function setup(t) {
  const f = await fixture();
  t.after(() => f.dispose());
  const game = await f.request("POST", "/v1/games", {
    slug: "save-reuse",
    title: "重复存档",
    summary: "内容相同的续存",
    orientation: "landscape",
    controls: ["touch"],
  });
  assert.equal(game.status, 201);
  const path = `/v1/me/games/${game.body.id}/saves/progress`;
  const token = await f.token();
  const worker = await hostWorker();
  const { db, stats } = wrapDb(f.db);
  const io = { heads: 0, puts: 0, bytes: 0, deletes: 0 };
  const objects = {
    head(key) {
      io.heads++;
      return f.bucket.head(key);
    },
    put(key, bytes, options) {
      io.puts++;
      io.bytes += bytes.byteLength;
      return f.bucket.put(key, bytes, options);
    },
    delete(key) {
      io.deletes++;
      return f.bucket.delete(key);
    },
  };
  async function send(payload) {
    const response = await worker.fetch(
      new Request(`https://gamewars.test${path}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
      { ...f.env, DB: db, OBJECTS: objects },
    );
    return { status: response.status, body: await response.json() };
  }
  const put = (expectedRevision, data, clientPlatform = "pc") =>
    send({ expectedRevision, data, clientPlatform });
  const key = async () => {
    const { objects } = await f.bucket.list({ prefix: "game-saves/" });
    assert.equal(objects.length, 1);
    return objects[0].key;
  };
  return { f, path, put, send, io, key, objects, stats };
}

test("摘要续存只发送同槽摘要，保留版本、平台、幂等和账号边界", async (t) => {
  const { f, path, send, io, key, stats } = await setup(t);
  const data = { items: Array(16000).fill("inventory-item-123456789"), score: 7 };
  const first = await f.request("PUT", path, { expectedRevision: 0, data });
  assert.equal(first.headers.get("X-GameWars-Save-Reuse"), "1");
  const original = await key();
  const reuseSha256 = first.body.sha256;
  let full = 0;
  let compact = 0;
  for (const expectedRevision of [1, 2, 3]) {
    const base = { expectedRevision, clientPlatform: "pc" };
    full += Buffer.byteLength(JSON.stringify({ ...base, data }));
    compact += Buffer.byteLength(JSON.stringify({ ...base, reuseSha256 }));
    const result = await send({ ...base, reuseSha256 });
    assert.equal(result.status, 200);
    assert.equal(result.body.revision, expectedRevision + 1);
    assert.equal(result.body.size, first.body.size);
    assert.equal(result.body.sha256, reuseSha256);
  }
  t.diagnostic(`repeat request bytes: ${full} -> ${compact}`);
  assert.ok(compact < full / 1000);
  assert.deepEqual(io, { heads: 3, puts: 0, bytes: 0, deletes: 0 });
  assert.equal(stats.prepareSql.filter((sql) => sql.includes("game_saves")).length, 6);
  const stale = { expectedRevision: 3, clientPlatform: "pc", reuseSha256 };
  const replay = await f.request("PUT", path, stale, { key: "retry" });
  assert.equal(replay.body.revision, 4);
  assert.equal((await f.request("PUT", path, stale)).body.error, "SAVE_REVISION_CONFLICT");
  const next = { ...stale, expectedRevision: 4 };
  for (const invalid of [
    { ...next, data: null },
    { ...next, expectedRevision: 0 },
    { ...next, reuseSha256: null },
    { ...next, reuseSha256: "x".repeat(64) },
    { ...next, reuseSha256: "a".repeat(63) },
  ])
    assert.equal((await send(invalid)).status, 400);
  for (const other of [
    await f.request("PUT", path, next, { principal: "user:bob" }),
    await f.request("PUT", `${path}2`, next),
  ])
    assert.deepEqual(other.body, { error: "SAVE_REVISION_CONFLICT", currentRevision: 0 });
  const miss = await send({ ...next, reuseSha256: "0".repeat(64) });
  assert.equal(miss.status, 409);
  assert.equal(miss.body.error, "SAVE_DATA_REQUIRED");
  assert.equal(await key(), original);
  const read = await f.request("GET", path);
  assert.equal(read.body.revision, 4);
  assert.equal(read.body.clientPlatform, "pc");
  assert.deepEqual(read.body.data, data);
});

test("摘要续存也按完整请求的 512 KiB 限额检查", async (t) => {
  const { f, path, send, io } = await setup(t);
  const body = { expectedRevision: 0, data: "" };
  body.data = "a".repeat(512 * 1024 - JSON.stringify(body).length);
  const first = await f.request("PUT", path, body);
  assert.equal(first.status, 200);
  const result = await send({
    expectedRevision: 1,
    clientPlatform: "android-tablet",
    reuseSha256: first.body.sha256,
  });
  assert.equal(result.status, 413);
  assert.equal(result.body.error, "SAVE_PAYLOAD_TOO_LARGE");
  assert.deepEqual(io, { heads: 0, puts: 0, bytes: 0, deletes: 0 });
});

test("相同大存档连续续存只复核 R2 元数据，仍提交版本和平台", async (t) => {
  const { f, path, put, io, key, stats } = await setup(t);
  const data = { score: 7, items: Array(16000).fill("inventory-item-123456789") };
  const first = await f.request("PUT", path, { expectedRevision: 0, data });
  assert.equal(first.status, 200);
  const original = await key();
  for (const rev of [1, 2, 3]) {
    const saved = await put(rev, data, rev === 3 ? "android" : "pc");
    assert.equal(saved.status, 200);
    assert.equal(saved.body.revision, rev + 1);
    assert.equal(saved.body.sha256, first.body.sha256);
    assert.equal(saved.body.size, first.body.size);
  }
  const read = await f.request("GET", path);
  assert.equal(read.body.clientPlatform, "android");
  assert.equal(read.body.revision, 4);
  assert.deepEqual(read.body.data, data);
  const statements = stats.prepareSql.filter((sql) => sql.includes("game_saves")).length;
  t.diagnostic(`repeat PUT: ${JSON.stringify(io)}, statements=${statements}`);
  assert.equal(statements, 6);
  assert.deepEqual(io, { heads: 3, puts: 0, bytes: 0, deletes: 0 });
  assert.equal(await key(), original);
  const changed = { ...data, score: 8 };
  assert.equal((await put(4, changed)).status, 200);
  assert.notEqual(await key(), original);
  assert.deepEqual(io, { heads: 3, puts: 1, bytes: first.body.size, deletes: 1 });
  assert.deepEqual((await f.request("GET", path)).body.data, changed);
});

test("相同进度仍会修复丢失、无法核验或摘要不符的对象", async (t) => {
  const { f, path, put, send, key, io } = await setup(t);
  const data = { level: 4 };
  assert.equal((await f.request("PUT", path, { expectedRevision: 0, data })).status, 200);
  for (const rev of [1, 2, 3]) {
    const previous = await key();
    if (rev === 1) await f.bucket.delete(previous);
    if (rev === 2) await f.bucket.put(previous, JSON.stringify(data));
    if (rev === 3) {
      const bad = new TextEncoder().encode(JSON.stringify({ level: 9 }));
      await f.bucket.put(previous, bad, { sha256: await crypto.subtle.digest("SHA-256", bad) });
    }
    const list = await f.request("GET", path.slice(0, path.lastIndexOf("/")));
    const miss = await send({ expectedRevision: rev, reuseSha256: list.body.items[0].sha256 });
    assert.equal(miss.status, 409);
    assert.equal(miss.body.error, "SAVE_DATA_REQUIRED");
    assert.equal(io.puts, rev - 1);
    const saved = await put(rev, data);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.revision, rev + 1);
    assert.notEqual(await key(), previous);
    assert.deepEqual((await f.request("GET", path)).body.data, data);
  }
  assert.equal(io.puts, 3);
});

test("复核期间删档重建即使同版本也不能复活旧对象或误清理新档", async (t) => {
  const { f, path, put, key, objects, io } = await setup(t);
  const initial = { expectedRevision: 0, data: { level: 4 } };
  assert.equal((await f.request("PUT", path, initial)).status, 200);
  const head = objects.head;
  objects.head = async (old) => {
    const result = await head(old);
    assert.equal((await f.request("DELETE", path)).status, 200);
    const fresh = await f.request("PUT", path, { expectedRevision: 0, data: { level: 8 } });
    assert.equal(fresh.body.revision, 1);
    return result;
  };
  const conflict = await put(1, initial.data);
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.body, { error: "SAVE_REVISION_CONFLICT", currentRevision: 1 });
  assert.deepEqual(io, { heads: 1, puts: 0, bytes: 0, deletes: 0 });
  await key();
  assert.deepEqual((await f.request("GET", path)).body.data, { level: 8 });
});
