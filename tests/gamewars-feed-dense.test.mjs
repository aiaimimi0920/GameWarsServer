import assert from "node:assert/strict";
import test from "node:test";
import { id, seed, seedLarge } from "./feed-cost-fixture.mjs";
import { fixture } from "./fixture.mjs";
import { makeExecCtx, makeMemoryEdgeCache, withMockCaches, wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

const url = "https://gamewars.test/v1/games/feed?limit=20";
const hint = "X-GameWars-Feed-Bytes";

test("对象分页逐行复核首屏，复用整卡字节与已编码子页的条件标签，不混用元组", async (t) => {
  const f = await fixture({ identity: false });
  const { parse, stringify } = JSON;
  const digest = crypto.subtle.digest;
  const set = Uint8Array.prototype.set;
  try {
    await seedLarge(f.db);
    const worker = await hostWorker();
    let slices = 0;
    let heads = 0;
    let hashed = 0;
    let joins = 0;
    let bytes = 0;
    const prefix = new TextEncoder().encode('{"items":[');
    Uint8Array.prototype.set = function (source, offset = 0) {
      if (
        this.length === bytes &&
        offset === 0 &&
        source.length === prefix.length &&
        prefix.every((byte, i) => byte === source[i])
      )
        joins++;
      return set.call(this, source, offset);
    };
    JSON.parse = (value, ...args) => {
      if (typeof value === "string" && value.startsWith('[["slice-')) slices++;
      return parse(value, ...args);
    };
    JSON.stringify = (value, ...args) => {
      if (value?.publicationId && value.climaxSlices) heads++;
      return stringify(value, ...args);
    };
    crypto.subtle.digest = function (algorithm, data) {
      if (data.byteLength > 50000) hashed += data.byteLength;
      return digest.call(this, algorithm, data);
    };
    const { db, stats } = wrapDb(f.db);
    const get = async (suffix, headers = {}, binding = db, method = "GET") => {
      const path = `https://gamewars.test/v1/games/feed${suffix}`;
      const queries = stats.prepareSql.length;
      joins = slices = heads = hashed = 0;
      const res = await worker.fetch(new Request(path, { headers, method }), {
        ...f.env,
        DB: binding,
        PUBLIC_EDGE_CACHE_SECONDS: "0",
      });
      const body = await res.text();
      if (binding === db) assert.equal(stats.prepareSql.length, queries + 1);
      return {
        response: { status: res.status, tag: res.headers.get("ETag"), body },
        joins,
        fullTag: res.headers.get("X-GameWars-Feed-ETag"),
        cost: [slices, heads, hashed],
      };
    };
    const cold = await get("", {}, wrapDb(f.db).db);
    bytes = Buffer.byteLength(cold.response.body);
    const native = await get("?limit=20");
    const hot = await get("");
    assert.deepEqual(hot.response, cold.response);
    const tag = { "If-None-Match": hot.response.tag };
    const check = await get("?limit=10", tag);
    assert.deepEqual(check.response, { status: 304, tag: hot.response.tag, body: "" });
    const replay = await get("?limit=10");
    assert.deepEqual(replay.response, cold.response);
    const head = await get("", {}, db, "HEAD");
    assert.deepEqual(head.response, { status: 200, tag: hot.response.tag, body: "" });
    const trimmed = await get("", {
      "If-None-Match": '"older"',
      "X-GameWars-Known-Manifests": `${id(1)}:${id(1)}`,
    });
    const subset = parse(cold.response.body);
    delete subset.items[0].files;
    subset.items[0].filesUnchanged = true;
    assert.deepEqual(trimmed.response, { status: 200, tag: null, body: stringify(subset) });
    assert.equal(trimmed.fullTag, hot.response.tag);
    const unknown = await get("", {
      "If-None-Match": '"older"',
      "X-GameWars-Known-Manifests": `${id(99)}:${id(99)}`,
    });
    assert.deepEqual(unknown.response, { ...cold.response, tag: null });
    assert.equal(unknown.fullTag, hot.response.tag);
    const copies = [hot, replay, check, head, trimmed, unknown].map((result) => result.joins);
    t.diagnostic(`10 x 512 full joins [first,replay,304,HEAD,trimmed,unknown]: ${copies}`);
    assert.deepEqual(copies, [1, 1, 0, 0, 0, 1]);
    // 卡片完全相同但没有下一页时，旧标签不再适用。
    await f.db
      .prepare("UPDATE game_publications SET state='unlisted' WHERE id>?")
      .bind(id(10))
      .run();
    const last = await get("", tag);
    assert.equal(last.response.status, 200);
    assert.notEqual(last.response.tag, hot.response.tag);
    assert.deepEqual(parse(last.response.body), { ...parse(hot.response.body), nextAfter: null });
    assert.deepEqual((await get("", tag)).response, last.response);
    await f.db
      .prepare("UPDATE game_publications SET state='published' WHERE id>?")
      .bind(id(10))
      .run();
    // 有缺口的子页不能按首屏连续前缀截断，恢复可见性后也不能拿到旧标签。
    await f.db
      .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
      .bind(id(3))
      .run();
    const gap = await get("?q=作品", tag);
    assert.equal(gap.response.status, 200);
    assert.deepEqual(gap.response, (await get("", {}, wrapDb(f.db).db)).response);
    const gapReplay = await get("?q=作品");
    assert.deepEqual(gapReplay.response, gap.response);
    await f.db
      .prepare("UPDATE game_publications SET state='published' WHERE id=?")
      .bind(id(3))
      .run();
    assert.deepEqual((await get("", { "If-None-Match": gap.response.tag })).response, hot.response);
    const identical = await get("?limit=20&q=作品");
    assert.deepEqual(identical.response, native.response);
    const delta = await get("?limit=20&q=作品", {
      ...tag,
      "X-GameWars-Known-Manifests": `${id(1)}:${id(1)}`,
    });
    const expected = parse(native.response.body);
    delete expected.items[0].files;
    expected.items[0].filesUnchanged = true;
    assert.deepEqual(delta.response, { status: 200, tag: null, body: stringify(expected) });
    const tuples = await get("?limit=20", { "X-GameWars-Manifest-Format": "tuples-v1" });
    assert.notEqual(tuples.response.tag, native.response.tag);
    const alternate = await get("?limit=20&q=作品", { "If-None-Match": native.response.tag });
    assert.deepEqual(alternate.response, { status: 304, tag: native.response.tag, body: "" });
    const alternateDelta = await get("?limit=20&q=作品", {
      ...tag,
      "X-GameWars-Known-Manifests": `${id(1)}:${id(1)}`,
    });
    assert.deepEqual(alternateDelta.response, delta.response);
    assert.equal(alternateDelta.fullTag, native.response.tag);
    assert.equal(alternateDelta.cost[2], 0);
    const legacy = await get("");
    assert.deepEqual(legacy.response, cold.response);
    const tupleCheck = await get("", tag);
    assert.deepEqual(tupleCheck.response, check.response);
    const afterTuples = async (indices) => {
      const result = await get("", {
        "If-None-Match": '"older"',
        "X-GameWars-Known-Manifests": indices.map((i) => `${id(i)}:${id(i)}`).join(","),
      });
      assert.equal(result.fullTag, hot.response.tag);
      assert.equal(result.response.tag, null);
      t.diagnostic(
        `after tuples known=${indices.length}: hash=${result.cost[2]} joins=${result.joins}`,
      );
      assert.equal(result.cost[2], 0);
      return result;
    };
    const mixed = await afterTuples([1]);
    assert.deepEqual(mixed.response, trimmed.response);
    assert.equal(mixed.joins, 0);
    const all = await afterTuples(Array.from({ length: 10 }, (_, i) => i + 1));
    assert.equal(all.joins, 0);
    const reduced = parse(cold.response.body);
    for (const item of reduced.items) {
      delete item.files;
      item.filesUnchanged = true;
    }
    assert.deepEqual(all.response, { status: 200, tag: null, body: stringify(reduced) });
    const stale = await afterTuples([99]);
    assert.deepEqual(stale.response, unknown.response);
    assert.equal(stale.joins, 1);
    await get("?limit=20");
    await f.db.prepare("UPDATE game_versions SET title='新标题' WHERE id=?").bind(id(4)).run();
    const changed = await get("", tag);
    assert.equal(changed.response.status, 200);
    assert.notEqual(changed.response.tag, hot.response.tag);
    assert.deepEqual(changed.response, (await get("", {}, wrapDb(f.db).db)).response);
    t.diagnostic(
      `10 x 512 [slices,heads,hash bytes]: cold=${cold.cost} hot=${hot.cost} 304=${check.cost} replay=${replay.cost} trimmed=${trimmed.cost} gap=${gapReplay.cost} equal=${identical.cost} alternate=${alternate.cost} after-tuples=${legacy.cost} 304-tuples=${tupleCheck.cost} renamed=${changed.cost}`,
    );
    assert.deepEqual(cold.cost, [10, 10, bytes]);
    assert.deepEqual(hot.cost, [0, 0, bytes]);
    assert.deepEqual(check.cost, [0, 0, 0]);
    assert.deepEqual(replay.cost, [0, 0, 0]);
    assert.deepEqual(trimmed.cost, [0, 0, 0]);
    assert.deepEqual(gapReplay.cost, [0, 0, 0]);
    assert.deepEqual(identical.cost, [0, 0, 0]);
    assert.deepEqual(alternate.cost, [0, 0, 0]);
    assert.deepEqual(legacy.cost, [0, 10, bytes]);
    assert.deepEqual(tupleCheck.cost, [0, 0, 0]);
    assert.deepEqual(changed.cost, [1, 1, Buffer.byteLength(changed.response.body)]);
  } finally {
    Uint8Array.prototype.set = set;
    crypto.subtle.digest = digest;
    JSON.parse = parse;
    JSON.stringify = stringify;
    await f.dispose();
  }
});

test("边缘命中同标签对象子页时增量不拉流，替换子页后仍以边缘正文为准", async (t) => {
  const f = await fixture({ identity: false });
  try {
    await seedLarge(f.db);
    const { db } = wrapDb(f.db);
    const worker = await hostWorker();
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    const root = "https://gamewars.test/v1/games/feed";
    const get = (suffix, headers = {}, ttl = "60") =>
      worker.fetch(
        new Request(root + suffix, { headers }),
        { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: ttl },
        ctx,
      );
    await withMockCaches(edge.cache, async () => {
      await (await get("?limit=20", {}, "0")).arrayBuffer();
      const primed = await get("", {}, "0");
      const text = await primed.text();
      const miss = await get("", { "If-None-Match": primed.headers.get("ETag") });
      assert.equal(miss.status, 304);
      assert.equal(miss.headers.get("X-Traffic-Cache"), "MISS");
      assert.equal(await drain(), 0);
      const full = await get("");
      assert.equal(full.headers.get("X-Traffic-Cache"), "HIT");
      assert.equal(full.headers.get("ETag"), primed.headers.get("ETag"));
      assert.equal(await full.text(), text);
      let bytes = 0;
      let cancelled = 0;
      edge.cache.match = async (key) => {
        const hit = edge.entries.get(typeof key === "string" ? key : key.url);
        if (!hit) return;
        const stream = new ReadableStream(
          {
            pull(controller) {
              bytes += hit.bytes.byteLength;
              controller.enqueue(hit.bytes);
              controller.close();
            },
            cancel() {
              cancelled++;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(stream, { headers: hit.headers });
      };
      const expected = JSON.parse(text);
      delete expected.items[0].files;
      expected.items[0].filesUnchanged = true;
      const verify = async () => {
        const delta = await get("", {
          "If-None-Match": '"older"',
          "X-GameWars-Known-Manifests": `${id(1)}:${id(1)}`,
        });
        assert.equal(delta.headers.get("X-Traffic-Cache"), "HIT");
        assert.equal(delta.headers.get("X-GameWars-Feed-ETag"), full.headers.get("ETag"));
        assert.equal(delta.headers.get("Cache-Control"), "private, no-store");
        assert.equal(await delta.text(), JSON.stringify(expected));
      };
      await verify();
      t.diagnostic(
        `10 x 512 edge delta: ${bytes} of ${Buffer.byteLength(text)} bytes pulled, cancelled=${cancelled}`,
      );
      assert.deepEqual([bytes, cancelled], [0, 1]);
      await (await get("?limit=5", {}, "0")).arrayBuffer();
      await verify();
      assert.deepEqual([bytes, cancelled], [Buffer.byteLength(text), 1]);
    });
  } finally {
    await f.dispose();
  }
});

test("20 × 32 中型清单只重编变更卡，私有增量按实际投影长度预留", async (t) => {
  const f = await fixture({ identity: false });
  const stringify = JSON.stringify;
  try {
    await seed(f.db);
    await f.db.batch([
      f.db
        .prepare(`WITH RECURSIVE seq(n) AS (SELECT 8 UNION ALL SELECT n+1 FROM seq WHERE n<31)
        INSERT INTO game_version_files SELECT id,n||'.bin',lower(hex(randomblob(32))),1,
        'application/octet-stream' FROM games CROSS JOIN seq WHERE id<=?`)
        .bind(id(21)),
      f.db
        .prepare("UPDATE game_versions SET file_count=32,total_bytes=32 WHERE id<=?")
        .bind(id(21)),
    ]);
    const worker = await hostWorker();
    for (const tuples of [true, false]) {
      const { db } = wrapDb(f.db);
      const headers = tuples ? { "X-GameWars-Manifest-Format": "tuples-v1" } : {};
      const get = (extra = {}, binding = db) =>
        worker.fetch(new Request(url, { headers: { ...headers, ...extra } }), {
          ...f.env,
          DB: binding,
          PUBLIC_EDGE_CACHE_SECONDS: "0",
        });
      const first = await get();
      const tag = first.headers.get("ETag");
      const expected = await first.json();
      const title = tuples ? "新版🌍" : "再改一次";
      await f.db.prepare("UPDATE game_versions SET title=? WHERE id=?").bind(title, id(1)).run();
      expected.items[0].title = title;
      let rows = 0;
      let cards = 0;
      JSON.stringify = (value, ...args) => {
        if (value?.publicationId) cards++;
        if (value?.items) cards += value.items.length;
        if (Array.isArray(value) && value.length === 32) rows += value.length;
        for (const item of value?.items ?? [value]) rows += item?.files?.length ?? 0;
        return stringify(value, ...args);
      };
      const changed = await get({ "If-None-Match": tag });
      t.diagnostic(`tuples=${tuples} renamed: ${cards} cards and ${rows} file rows encoded`);
      assert.deepEqual([cards, rows], [1, 0]);
      if (!tuples) {
        cards = rows = 0;
        const subset = await worker.fetch(new Request("https://gamewars.test/v1/games/feed"), {
          ...f.env,
          DB: db,
          PUBLIC_EDGE_CACHE_SECONDS: "0",
        });
        const body = await subset.text();
        const items = expected.items.slice(0, 10);
        t.diagnostic(`10 x 32 hot subset: ${cards} extra cards and ${rows} file rows encoded`);
        assert.equal(body, stringify({ items, nextAfter: id(10) }));
        assert.deepEqual([cards, rows], [0, 0]);
      }
      JSON.stringify = stringify;
      assert.equal(changed.status, 200);
      assert.equal(await changed.text(), stringify(expected));
      const known = expected.items.map((i) => `${i.publicationId}:${i.versionId}`).join(",");
      const request = { "If-None-Match": tag, "X-GameWars-Known-Manifests": known };
      const delta = await get(request);
      const text = await delta.text();
      assert.equal(delta.headers.get("ETag"), null);
      assert.equal(delta.headers.get("X-GameWars-Feed-ETag"), changed.headers.get("ETag"));
      assert.equal(delta.headers.get(hint), tuples ? String(Buffer.byteLength(text)) : null);
      for (const card of expected.items) {
        delete card.files;
        card.filesUnchanged = true;
      }
      assert.equal(text, stringify(expected));
      if (tuples) {
        const refs = await get({ ...request, "X-GameWars-Card-Delta": "refs-v1" });
        const bytes = await refs.text();
        assert.equal(refs.headers.get(hint), String(Buffer.byteLength(bytes)));
        assert.equal(JSON.parse(bytes).reusedCards.length, 19);
        assert.deepEqual(JSON.parse(bytes).items, [expected.items[0]]);
      }
      await f.db
        .prepare("UPDATE game_publications SET state='unlisted' WHERE id=?")
        .bind(id(1))
        .run();
      const shifted = await get();
      const cold = await get({}, wrapDb(f.db).db);
      assert.equal(shifted.headers.get("ETag"), cold.headers.get("ETag"));
      assert.equal(await shifted.text(), await cold.text());
      await f.db
        .prepare("UPDATE game_publications SET state='published' WHERE id=?")
        .bind(id(1))
        .run();
    }
  } finally {
    JSON.stringify = stringify;
    await f.dispose();
  }
});
