import assert from "node:assert/strict";
import test from "node:test";
import { id, seed } from "./feed-cost-fixture.mjs";
import { fixture } from "./fixture.mjs";
import { wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

const url = "https://gamewars.test/v1/games/feed?limit=20";
const hint = "X-GameWars-Known-Manifests";

test("首屏声明完全一致才省解析，304 仍读 D1，换页和非规范声明不冒用旧清单", async (t) => {
  const f = await fixture({ identity: false });
  const check = RegExp.prototype.test;
  try {
    await seed(f.db);
    const worker = await hostWorker();
    const { db, stats } = wrapDb(f.db);
    const get = (extra = {}) =>
      worker.fetch(
        new Request(url, {
          headers: { "X-GameWars-Manifest-Format": "tuples-v1", ...extra },
        }),
        { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" },
      );
    const first = await get();
    const tag = first.headers.get("ETag");
    const pairs = (await first.json()).items.map((i) => `${i.publicationId}:${i.versionId}`);
    assert.equal(pairs.length, 20);
    const raw = pairs.join(",");
    const refresh = (value) => get({ "If-None-Match": tag, [hint]: value });
    assert.equal((await refresh(raw)).status, 304);
    const before = stats.prepareSql.length;
    let checks = 0;
    RegExp.prototype.test = function (value) {
      if (
        typeof value === "string" &&
        value.length === 36 &&
        value.startsWith("00000000-0000-4000-8000-")
      )
        checks++;
      return check.call(this, value);
    };
    const warm = await refresh(raw);
    RegExp.prototype.test = check;
    assert.equal(warm.status, 304);
    assert.ok(stats.prepareSql.length > before);
    t.diagnostic(`20 pairs, warm 304: ${checks} UUID checks`);
    assert.equal(checks, 0);
    for (const invalid of [
      raw.replace(":", "="),
      `A${raw.slice(1)}`,
      [pairs[1], ...pairs.slice(1)].join(","),
    ]) {
      const rejected = await refresh(invalid);
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json()).error, "INVALID_MANIFEST_HINT");
    }
    assert.equal((await refresh([...pairs].reverse().join(","))).status, 304);
    await f.db
      .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
      .bind(id(1))
      .run();
    const shifted = await refresh(raw);
    assert.equal(shifted.status, 200);
    const { items } = await shifted.json();
    assert.equal(items[0].publicationId, id(2));
    assert.ok(items.slice(0, 19).every((item) => item.filesUnchanged));
    assert.equal(items[19].files.length, 8);
    const partial = await (await refresh(`${id(2)}:${id(99)},${pairs[2]}`)).json();
    assert.equal(partial.items[0].files.length, 8);
    assert.equal(partial.items[1].filesUnchanged, true);
  } finally {
    RegExp.prototype.test = check;
    await f.dispose();
  }
});
