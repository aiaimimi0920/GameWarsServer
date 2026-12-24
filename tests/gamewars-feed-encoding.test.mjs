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

test("首屏回源仍重查可见性，但未变时不再编码完整页或计算大正文摘要", async () => {
  const f = await fixture();
  const stringify = JSON.stringify;
  const digest = crypto.subtle.digest;
  try {
    const a = await seedPublishedWithHtml(f, { slug: "encoding-big", html: "aaaa" });
    await seedPublishedWithHtml(f, { slug: "encoding-small", html: "bbb" });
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
    const worker = await hostWorker();
    const { db, stats } = wrapDb(f.db);
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "0" };
    const get = (headers = {}, method = "GET") =>
      worker.fetch(new Request(url, { headers, method }), env);
    let encodes = 0;
    let hashes = 0;
    JSON.stringify = (value, ...rest) => {
      if (value?.items?.some?.((item) => item?.files?.length === 512)) encodes++;
      return stringify(value, ...rest);
    };
    crypto.subtle.digest = function (algorithm, data) {
      if (data.byteLength > 50000) hashes++;
      return digest.call(this, algorithm, data);
    };
    const first = await get();
    const full = await first.text();
    const tag = tagOf(full);
    assert.equal(first.headers.get("etag"), tag);
    assert.deepEqual([encodes, hashes], [1, 1]);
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
    assert.deepEqual([encodes, hashes], [1, 1]);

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
    assert.deepEqual([encodes, hashes], [2, 2]);
    assert.equal((await get({ "If-None-Match": tagOf(revised) })).status, 304);
    assert.deepEqual([encodes, hashes], [2, 2]);
  } finally {
    JSON.stringify = stringify;
    crypto.subtle.digest = digest;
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
