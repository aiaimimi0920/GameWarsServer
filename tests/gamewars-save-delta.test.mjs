import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("同内容跨端续存：仅显式协商且版本前进时跳过 R2 与正文", async (t) => {
  const f = await fixture();
  try {
    const game = await f.request("POST", "/v1/games", {
      slug: "save-delta",
      title: "跨端续存",
      summary: "条件读取",
      orientation: "landscape",
      controls: ["touch"],
    });
    assert.equal(game.status, 201);
    const path = `/v1/me/games/${game.body.id}/saves/progress`;
    const data = { progress: "z".repeat(500000) };
    const first = await f.request("PUT", path, { expectedRevision: 0, data });
    assert.equal(first.status, 200);
    const { sha256, size } = first.body;
    const next = await f.request("PUT", path, {
      expectedRevision: 1,
      clientPlatform: "android",
      reuseSha256: sha256,
    });
    assert.equal(next.status, 200);
    const worker = await hostWorker();
    const token = await f.token();
    const { db, stats } = wrapDb(f.db);
    let reads = 0;
    const env = {
      ...f.env,
      DB: db,
      OBJECTS: {
        get(key) {
          reads++;
          return f.bucket.get(key);
        },
      },
    };
    const hint = `1:${sha256}`;
    const accept = { "X-GameWars-Save-Delta": "1" };
    const get = (known, extra = accept) =>
      worker.fetch(
        new Request(`https://gamewars.test${path}`, {
          headers: {
            authorization: `Bearer ${token}`,
            ...(known === null ? {} : { "X-GameWars-Known-Save": known }),
            ...extra,
          },
        }),
        env,
      );
    const legacy = await get(hint, {});
    const full = await legacy.text();
    assert.deepEqual(JSON.parse(full).data, data);
    assert.equal(reads, 1);
    stats.prepareSql.length = 0;
    reads = 0;
    const fresh = await get(hint);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers.get("X-GameWars-Save-Delta"), "1");
    assert.equal(fresh.headers.get("Cache-Control"), "private, no-store");
    const delta = await fresh.text();
    assert.deepEqual(JSON.parse(delta), {
      slot: "progress",
      revision: 2,
      size,
      sha256,
      clientPlatform: "android",
    });
    assert.equal(stats.prepareSql.filter((sql) => sql.includes("FROM game_saves")).length, 1);
    assert.equal(reads, 0);
    t.diagnostic(
      `save GET: R2 1 -> 0, body ${Buffer.byteLength(full)} -> ${Buffer.byteLength(delta)} bytes`,
    );
    assert.ok(delta.length * 1000 < full.length);
    assert.equal((await get(`2:${sha256}`)).status, 204);
    assert.equal((await get("invalid")).status, 400);
    assert.equal(reads, 0);
    for (const known of [null, `3:${sha256}`, `1:${"0".repeat(64)}`]) {
      const response = await get(known);
      assert.equal(response.headers.has("X-GameWars-Save-Delta"), false);
      assert.deepEqual((await response.json()).data, data);
    }
    assert.equal(reads, 3);
    const headers = { ...accept, "X-GameWars-Known-Save": hint };
    assert.equal((await f.request("GET", path, undefined, { headers, token: null })).status, 401);
    const other = await f.request("GET", path, undefined, { headers, principal: "user:bob" });
    assert.equal(other.body.revision, 0);
    assert.equal(other.body.data, null);
    const changed = await f.request("PUT", path, { expectedRevision: 2, data: { score: 9 } });
    assert.equal(changed.status, 200);
    assert.deepEqual((await (await get(hint)).json()).data, { score: 9 });
    assert.equal(reads, 4);
  } finally {
    await f.dispose();
  }
});
