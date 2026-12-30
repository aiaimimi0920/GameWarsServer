import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

test("发布、下架和互动直接按业务结果失效，不回查作者或复制响应", async (t) => {
  const f = await fixture();
  const { ctx, drain } = makeExecCtx();
  try {
    const { pubId, verId } = await seedPublishedWithHtml(f, { slug: "purge-cost", html: "page" });
    const { id } = await f.db.prepare("SELECT id FROM game_creators").first();
    const worker = await hostWorker();
    const edge = makeMemoryEdgeCache();
    const author = await f.token("user:author");
    const player = await f.token("user:player");
    const base = "https://gamewars.test/v1";
    const creator = `${base}/games/creators/${id}`;
    const detail = `${base}/games/feed/${pubId}`;
    const social = `${detail}/social`;
    const feed = `${base}/games/feed?limit=10`;
    const { db, stats } = wrapDb(f.db);
    const batchesSent = t.mock.method(db, "batch");
    const env = { ...f.env, DB: db, PUBLIC_EDGE_CACHE_SECONDS: "60" };
    const mutate = async (path, body, token = author, key = randomUUID(), status = 200) => {
      const request = new Request(`${base}/${path}`, {
        method: path.startsWith("me/") ? "PUT" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify(body),
      });
      const response = await worker.fetch(request, env, ctx);
      assert.equal(response.status, status);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(await drain(), 0);
      return response.json();
    };
    const warm = async (...keys) => {
      for (const key of keys) await edge.cache.put(new Request(key), new Response("old"));
    };
    await withMockCaches(edge.cache, async () => {
      const clones = t.mock.method(Response.prototype, "clone");
      const unlist = `game-publications/${pubId}/unlist`;
      const publish = `game-versions/${verId}/publish`;
      const publicationKeys = [creator, detail, `${detail}?view=cards`, social, feed];
      await warm(...publicationKeys);
      await mutate(unlist, { revision: 99 }, author, randomUUID(), 409);
      assert.equal(edge.entries.size, publicationKeys.length);
      stats.prepareSql.length = 0;
      stats.batchCalls = 0;
      batchesSent.mock.resetCalls();
      const hidden = await mutate(unlist, { revision: 1 });
      assert.equal(hidden.state, "unlisted");
      assert.equal(hidden.id, pubId);
      assert.equal(edge.entries.size, 0);
      await warm(...publicationKeys);
      const key = randomUUID();
      const result = await mutate(publish, { revision: 2 }, author, key);
      assert.equal(result.state, "published");
      assert.equal(result.id, pubId);
      assert.equal(edge.entries.size, 0);
      const prepares = stats.prepareSql.length;
      const batches = stats.batchCalls;
      // 两个写路径每个预编译语句都执行一次，batch 内的语句只占一次调用。
      const standalone =
        prepares - batchesSent.mock.calls.reduce((n, call) => n + call.arguments[0].length, 0);
      await warm(...publicationKeys);
      assert.deepEqual(await mutate(publish, { revision: 2 }, author, key), result);
      assert.equal(edge.entries.size, 0);
      for (const receipt of [hidden, result]) {
        assert.equal("creatorId" in receipt, false);
        assert.equal(JSON.stringify(receipt).includes(id), false);
      }
      await warm(creator, social, feed);
      await mutate(`me/games/${pubId}/social/like`, { enabled: true }, player);
      assert.deepEqual([...edge.entries.keys()], [creator, feed]);
      await warm(social);
      await mutate(`me/games/${pubId}/social/follow`, { enabled: true }, player);
      assert.deepEqual([...edge.entries.keys()], [feed]);
      await warm(creator);
      await mutate("me/game-creator", { displayName: "作者", bio: "简介" });
      assert.deepEqual([...edge.entries.keys()], [feed]);
      t.diagnostic(
        `unlist + publish: ${prepares} statements, ${standalone} standalone, ${batches} batches; six successful requests: ${clones.mock.callCount()} response clones`,
      );
      assert.equal(batches, 2);
      assert.equal(standalone, 2);
      assert.equal(prepares, 12);
      assert.equal(clones.mock.callCount(), 0);
    });
  } finally {
    await drain();
    await f.dispose();
  }
});
