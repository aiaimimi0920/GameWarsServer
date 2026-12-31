import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
const tagOf = (body) => `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;

async function seedBigGame(f, slug = "encoding-big") {
  const a = await seedPublishedWithHtml(f, { slug, html: "aaaa" });
  await f.db.batch([
    f.db
      .prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 511)
        INSERT INTO game_version_files (version_id, path, sha256, size, content_type)
        SELECT ?, 'assets/' || n || '.bin', lower(hex(randomblob(32))), 16, 'application/octet-stream' FROM seq`)
      .bind(a.verId),
    f.db
      .prepare("UPDATE game_versions SET file_count=512,total_bytes=8180 WHERE id=?")
      .bind(a.verId),
  ]);
  return a;
}

test("首屏回源仍重查可见性，未变时不解析切片、编码卡片或计算大正文摘要", async (t) => {
  const f = await fixture();
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const digest = crypto.subtle.digest;
  try {
    const a = await seedBigGame(f);
    const b = await seedPublishedWithHtml(f, { slug: "encoding-small", html: "bbb" });
    await f.db.batch(
      [a, b].flatMap(({ verId }) =>
        [0, 1, 2].map((n) =>
          f.db
            .prepare(`INSERT INTO game_version_slices (version_id, ordinal, slice_id, title, loadout_tags_json,
        clip_path, duration_ms, preload_files_json, preload_bytes, preset_path)
        VALUES (?, ?, ?, '挑战', '["双刀"]', 'clip.mp4', 12000, ?, ?, 'preset.json')`)
            .bind(
              verId,
              n,
              `boss-${n}`,
              stringify(
                verId === a.verId
                  ? Array.from({ length: 64 }, (_, i) => `assets/${i + 1}.bin`)
                  : ["index.html"],
              ),
              verId === a.verId ? 1024 : 3,
            ),
        ),
      ),
    );
    const worker = await hostWorker();
    const { db, stats } = wrapDb(f.db);
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const get = (headers = {}, method = "GET") =>
      worker.fetch(new Request(url, { headers, method }), env);
    let encodes = 0;
    let cardEncodes = 0;
    let manifestKeys = 0;
    let sliceParses = 0;
    let hashes = 0;
    JSON.stringify = (value, ...rest) => {
      if (value?.items?.some?.((item) => item?.files?.length === 512)) encodes++;
      if (value?.publicationId && value.climaxSlices) cardEncodes++;
      if (Array.isArray(value) && value[0] === a.pubId && value[1] === a.verId && value[2] === 512)
        manifestKeys++;
      return stringify(value, ...rest);
    };
    JSON.parse = (value, ...rest) => {
      if (
        typeof value === "string" &&
        (value.startsWith('[["boss-') || value.startsWith('[{"id":"boss-'))
      )
        sliceParses++;
      return parse(value, ...rest);
    };
    crypto.subtle.digest = function (algorithm, data) {
      if (data.byteLength > 50000) hashes++;
      return digest.call(this, algorithm, data);
    };
    const first = await get();
    const full = await first.text();
    const tag = tagOf(full);
    assert.equal(first.headers.get("etag"), tag);
    assert.deepEqual([encodes, hashes], [0, 1]);
    assert.equal(cardEncodes, 2);
    cardEncodes = 0;
    assert.equal(sliceParses, 2);
    assert.equal(manifestKeys, 1);
    sliceParses = 0;
    const conditional = {
      "If-None-Match": `W/${tag}`,
      "X-GameWars-Known-Manifests": `${a.pubId}:${a.verId}`,
    };
    const unchanged = await get(conditional);
    assert.equal(unchanged.status, 304);
    assert.equal(await unchanged.text(), "");
    const head = await get({}, "HEAD");
    assert.equal(head.headers.get("etag"), tag);
    assert.equal(await head.text(), "");
    assert.equal(await (await get()).text(), full);
    assert.equal(stats.prepareSql.filter((sql) => sql.includes(" AS files_json")).length, 4);
    assert.deepEqual([encodes, hashes], [0, 1]);
    t.diagnostic(`3 hot reads: slice parses=${sliceParses}, card encodes=${cardEncodes}`);
    assert.deepEqual([sliceParses, cardEncodes], [0, 0]);
    assert.equal(manifestKeys, 1, "304、HEAD 和完整热读均不重复编码清单键");

    // 文件和版本不变，只有发布时间变化，也必须重建强标签。
    await f.db
      .prepare("UPDATE game_publications SET published_at=published_at+1 WHERE id=?")
      .bind(a.pubId)
      .run();
    const changed = await get({ "If-None-Match": tag });
    assert.equal(changed.status, 200);
    const revised = await changed.text();
    assert.notEqual(revised, full);
    assert.equal(changed.headers.get("etag"), tagOf(revised));
    assert.deepEqual([encodes, hashes], [0, 2]);
    assert.equal(cardEncodes, 1);
    assert.equal((await get({ "If-None-Match": tagOf(revised) })).status, 304);
    assert.deepEqual([encodes, hashes], [0, 2]);
    assert.equal(cardEncodes, 1);
    assert.equal(sliceParses, 1);

    // 同一版本的切片元数据和小清单都应服从当前查询，而不是只比较 ID 和条数。
    await f.db
      .prepare("UPDATE game_version_slices SET title='新挑战' WHERE version_id=? AND ordinal=2")
      .bind(a.verId)
      .run();
    const changedSlices = await get({ "If-None-Match": tagOf(revised) });
    const sliceBody = await changedSlices.text();
    assert.equal(changedSlices.headers.get("etag"), tagOf(sliceBody));
    assert.equal(
      parse(sliceBody).items.find((i) => i.publicationId === a.pubId).climaxSlices[2].title,
      "新挑战",
    );
    assert.equal(sliceParses, 2);
    const newHash = "d".repeat(64);
    await f.db
      .prepare("UPDATE game_version_files SET sha256=? WHERE version_id=?")
      .bind(newHash, b.verId)
      .run();
    const changedSmall = await get({ "If-None-Match": tagOf(sliceBody) });
    const smallBody = await changedSmall.text();
    assert.equal(changedSmall.headers.get("etag"), tagOf(smallBody));
    assert.equal(
      parse(smallBody).items.find((i) => i.publicationId === b.pubId).files[0].sha256,
      newHash,
    );
    assert.equal(sliceParses, 3);
  } finally {
    JSON.stringify = stringify;
    JSON.parse = parse;
    crypto.subtle.digest = digest;
    await f.dispose();
  }
});

test("首屏部分变动只编码变更卡；不同增量请求直接取各自需要的公开卡字节", async (t) => {
  const f = await fixture();
  const stringify = JSON.stringify;
  const OriginalResponse = globalThis.Response;
  try {
    const a = await seedBigGame(f, "segments-a");
    const b = await seedBigGame(f, "segments-b");
    const c = await seedBigGame(f, "segments-c");
    const tiny = await seedPublishedWithHtml(f, { slug: "segments-tiny", html: "d" });
    const worker = await hostWorker();
    const env = { ...f.env, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const get = (headers = {}, target = url) => worker.fetch(new Request(target, { headers }), env);
    // 用普通分页解析后整页序列化作对照，包含多字节和类似 JSON 边界的用户文本。
    const reference = async () =>
      stringify(await (await get({}, url.replace("limit=20", "limit=19"))).json());
    const initial = await reference();
    assert.equal(await (await get()).text(), initial);
    await f.db
      .prepare("UPDATE game_versions SET title=? WHERE id=?")
      .bind('试炼⚔️🥇"}],"files":[\\', b.verId)
      .run();
    const updated = await reference();
    assert.notEqual(initial, updated);
    const encoded = new Set();
    let manifestRows = 0;
    let wholeDeltas = 0;
    const record = (value) => {
      if (Array.isArray(value) && value.length === 512) manifestRows += value.length;
      for (const item of Array.isArray(value?.items) ? value.items : [value]) {
        if (item?.fileCount === 512) encoded.add(item.publicationId);
        if (item?.files?.length === 512) manifestRows += item.files.length;
      }
    };
    JSON.stringify = (value, ...rest) => {
      record(value);
      return stringify(value, ...rest);
    };
    globalThis.Response = class extends OriginalResponse {
      static json(value, init) {
        if (Array.isArray(value?.items)) wholeDeltas++;
        record(value);
        return OriginalResponse.json(value, init);
      }
    };
    const changed = await get({ "If-None-Match": tagOf(initial) });
    assert.equal(await changed.text(), updated);
    assert.equal(changed.headers.get("ETag"), tagOf(updated));
    t.diagnostic(`1 changed card: encoded ${encoded.size} card headers`);
    assert.deepEqual([...encoded], [b.pubId]);
    assert.equal(manifestRows, 0);
    encoded.clear();
    for (const known of [[a], [b, c], [c], [a, b, c], [a, b, c, tiny]]) {
      const response = await get({
        "If-None-Match": tagOf(initial),
        "X-GameWars-Known-Manifests": known.map((g) => `${g.pubId}:${g.verId}`).join(","),
      });
      const expected = JSON.parse(updated);
      for (const game of known) {
        const item = expected.items.find((i) => i.publicationId === game.pubId);
        delete item.files;
        item.filesUnchanged = true;
      }
      assert.equal(await response.text(), stringify(expected));
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      assert.equal(response.headers.get("ETag"), null);
      assert.equal(response.headers.get("X-GameWars-Feed-ETag"), tagOf(updated));
    }
    assert.equal(await (await get()).text(), updated);
    assert.equal(encoded.size, 0);
    assert.equal(manifestRows, 0);
    // 即使所有大清单都被裁剪，仍复用卡头，不再整页重新序列化。
    assert.equal(wholeDeltas, 0);
  } finally {
    JSON.stringify = stringify;
    globalThis.Response = OriginalResponse;
    await f.dispose();
  }
});

test("公开详情只复用首屏匹配的大清单，仍查询本次发布状态和版本", async (t) => {
  const f = await fixture();
  try {
    const { pubId, verId } = await seedBigGame(f);
    const worker = await hostWorker();
    const reads = [];
    const db = {
      prepare(sql) {
        const stmt = f.db.prepare(sql);
        if (!sql.includes("FROM game_publications p") || !sql.includes("WHERE p.id = ?"))
          return stmt;
        return {
          bind(...args) {
            return {
              async first() {
                const { results, meta } = await stmt.bind(...args).all();
                reads.push({
                  rows: meta.rows_read,
                  files: results[0]?.files_json,
                  bindings: args.length,
                  sql,
                });
                return results[0] ?? null;
              },
            };
          },
        };
      },
    };
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const detail = `https://gamewars.test/v1/games/feed/${pubId}`;
    const get = (path) => worker.fetch(new Request(path), env);
    const cold = await get(detail);
    const original = await cold.text();
    const first = await (await get(url)).json();
    assert.deepEqual(JSON.parse(original), first.items[0]);
    const hot = await get(detail);
    assert.equal(await hot.text(), original);
    assert.equal(hot.headers.get("etag"), cold.headers.get("etag"));
    t.diagnostic(`512 files detail rows: ${reads[0].rows} -> ${reads[1].rows}`);
    assert.equal(reads[1].files, null);
    assert.equal(reads[1].bindings, 2, "详情只绑定一个完整清单键和发布 ID");
    assert.ok(reads[0].rows - reads[1].rows >= 512);
    const card = await (await get(`${detail}?view=cards`)).json();
    assert.equal(card.files, undefined);
    assert.doesNotMatch(reads[2].sql, /game_version_files/);
    assert.equal(reads[2].bindings, 1);
    await f.db
      .prepare("UPDATE game_versions SET total_bytes=total_bytes+1 WHERE id=?")
      .bind(verId)
      .run();
    assert.equal((await (await get(detail)).json()).totalBytes, 8181);
    assert.equal(typeof reads[3].files, "string");
    await f.db.prepare("UPDATE game_versions SET revision=revision+1 WHERE id=?").bind(verId).run();
    assert.equal((await get(detail)).status, 404);
  } finally {
    await f.dispose();
  }
});

test("增量回源不构造待丢弃的完整正文，单飞只共享完整页", async (t) => {
  const f = await fixture();
  const OriginalResponse = globalThis.Response;
  try {
    const a = await seedBigGame(f);
    const b = await seedPublishedWithHtml(f, { slug: "encoding-peer", html: "peer" });
    const worker = await hostWorker();
    const { ctx, drain } = makeExecCtx();
    const edge = makeMemoryEdgeCache();
    const { db, stats } = wrapDb(f.db);
    const get = (game, ttl = "60", tag = '"older"', target = url) =>
      worker.fetch(
        new Request(target, {
          headers: game && {
            "If-None-Match": tag,
            "X-GameWars-Known-Manifests": `${game.pubId}:${game.verId}`,
          },
        }),
        { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: ttl },
        ctx,
      );
    // 非原生首屏不留快照，带提示的加入者只能从本次普通 GET 的共享字节里取数据。
    const cold = makeMemoryEdgeCache();
    const small = url.replace("limit=20", "limit=10");
    const [plain, joined] = await withMockCaches(cold.cache, () =>
      Promise.all([get(undefined, "60", undefined, small), get(a, "60", undefined, small)]),
    );
    assert.equal(await drain(), 0);
    assert.equal(stats.prepareSql.length, 1);
    assert.equal(cold.stats().puts, 1);
    const full = await plain.text();
    assert.equal(await (await get(undefined, "0")).text(), full);
    const tag = tagOf(full);
    const check = async (response, game) => {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      assert.equal(response.headers.get("X-GameWars-Feed-ETag"), tag);
      assert.equal(response.headers.get("ETag"), null);
      assert.match(response.headers.get("Vary"), /X-GameWars-Known-Manifests/i);
      const expected = JSON.parse(full);
      const card = expected.items.find((item) => item.publicationId === game.pubId);
      delete card.files;
      card.filesUnchanged = true;
      assert.deepEqual(await response.json(), expected);
    };
    await check(joined, a);
    await check(await get(a, "0", undefined, small), a);
    await check(await get(b, "0", undefined, small), b);
    let copies = 0;
    let fullReencodes = 0;
    globalThis.Response = class extends OriginalResponse {
      constructor(body, init) {
        if (body instanceof Uint8Array && body.byteLength === Buffer.byteLength(full)) copies++;
        super(body, init);
      }
      static json(value, init) {
        if (value?.items?.some?.((item) => item.files?.length === 512)) fullReencodes++;
        return OriginalResponse.json(value, init);
      }
    };
    await withMockCaches(edge.cache, async () => {
      await check(await get(a, "0"), a);
      const uncached = copies;
      const unchanged = await get(a, "0", tag);
      assert.equal(unchanged.status, 304);
      assert.equal(unchanged.body, null);
      assert.equal(copies, uncached);
      copies = 0;
      const prior = stats.prepareSql.length;
      const [left, right] = await Promise.all([get(a), get(b)]);
      assert.equal(await drain(), 0);
      assert.equal(stats.prepareSql.length - prior, 1);
      assert.equal(edge.stats().puts, 1);
      for (const response of [left, right])
        assert.equal(response.headers.get("X-Traffic-Cache"), "MISS");
      await check(left, a);
      await check(right, b);
      const shared = copies;
      assert.equal(await (await get()).text(), full);
      t.diagnostic(
        `full body constructions: uncached=${uncached}, two MISS incl. cache write=${shared}`,
      );
      assert.deepEqual([uncached, shared], [0, 1]);

      // 发布仍在，但客户端只认识旧版本。回源字节和同标签边缘流均应原样发送，仍是私有响应。
      fullReencodes = 0;
      const stale = { pubId: a.pubId, verId: b.verId };
      for (const ttl of ["0", "60"]) {
        const miss = await get(stale, ttl);
        assert.equal(miss.status, 200);
        assert.equal(miss.headers.get("Cache-Control"), "private, no-store");
        assert.equal(miss.headers.get("ETag"), null);
        assert.equal(miss.headers.get("X-GameWars-Feed-ETag"), tag);
        assert.match(miss.headers.get("Vary"), /X-GameWars-Known-Manifests/i);
        if (ttl === "60") assert.equal(miss.headers.get("X-Traffic-Cache"), "HIT");
        assert.equal(await miss.text(), full);
      }
      t.diagnostic(`obsolete hints: full reencodes=${fullReencodes}`);
      assert.equal(fullReencodes, 0);
      await check(await get(a), a);
      assert.equal(edge.stats().puts, 1);
    });
  } finally {
    globalThis.Response = OriginalResponse;
    await f.dispose();
  }
});

test("边缘增量只复用同标签对象，SWR 旧正文与新快照隔离", async () => {
  const f = await fixture();
  try {
    const game = await seedPublishedWithHtml(f, { slug: "encoding-edge", html: "first" });
    const worker = await hostWorker();
    const edge = makeMemoryEdgeCache();
    const { ctx, drain } = makeExecCtx();
    let parses = 0;
    const match = edge.cache.match;
    edge.cache.match = async (key) => {
      const hit = await match(key);
      if (hit) {
        const stream = hit.body;
        const reader = stream.getReader();
        const body = new ReadableStream(
          {
            async pull(controller) {
              const { done, value } = await reader.read();
              if (done) controller.close();
              else {
                parses++;
                controller.enqueue(value);
              }
            },
            cancel: () => reader.cancel(),
          },
          { highWaterMark: 0 },
        );
        return new Response(body, { headers: hit.headers });
      }
    };
    await withMockCaches(edge.cache, async () => {
      const get = (headers = {}, ttl = "60") =>
        worker.fetch(
          new Request(url, { headers }),
          { ...f.env, PUBLIC_EDGE_CACHE_SECONDS: ttl },
          ctx,
        );
      const original = await get();
      const before = await original.text();
      assert.equal(await drain(), 0);
      const hint = {
        "If-None-Match": '"older"',
        "X-GameWars-Known-Manifests": `${game.pubId}:${game.verId}`,
      };
      const verify = async (state, expected) => {
        const delta = await get(hint);
        assert.equal(delta.headers.get("X-Traffic-Cache"), state);
        assert.equal(delta.headers.get("X-GameWars-Feed-ETag"), tagOf(expected));
        const page = JSON.parse(expected);
        delete page.items[0].files;
        page.items[0].filesUnchanged = true;
        assert.deepEqual(await delta.json(), page);
      };
      await verify("HIT", before);
      assert.equal(parses, 0);
      await f.db
        .prepare("UPDATE game_publications SET published_at=published_at+1 WHERE id=?")
        .bind(game.pubId)
        .run();
      const after = await (await get({}, "0")).text();
      assert.notEqual(after, before);
      edge.entries.get(url).headers.set("X-Edge-Fresh-Until", "1");
      await verify("STALE", before);
      assert.equal(parses, 1);
      assert.equal(await drain(), 0);
      await verify("HIT", after);
      assert.equal(parses, 1);
      assert.equal(await (await get()).text(), after);
    });
  } finally {
    await f.dispose();
  }
});
