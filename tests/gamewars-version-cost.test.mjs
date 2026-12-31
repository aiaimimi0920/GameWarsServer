import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { syntheticMp4, withFixedLengthStreamShim, wrapDb } from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

const game = {
  slug: "version-cost",
  title: "版本测试",
  summary: "长清单与分块去重",
  orientation: "landscape",
  controls: ["touch"],
};

function bundle() {
  const paths = Array.from({ length: 505 }, (_, i) => `data/${"a".repeat(136)}-${i}.bin`);
  const climaxSlices = [1, 2, 3].map((n) => ({
    id: `slice-${n}`,
    title: `场景 ${n}`,
    loadoutTags: ["武器"],
    clipPath: `clip-${n}.mp4`,
    durationMs: 12000,
    presetPath: `preset-${n}.json`,
    preloadFiles: paths.slice(64 * n, 64 * n + 64),
  }));
  const entry = "index.html";
  const manifest = {
    ...game,
    schemaVersion: 1,
    entry,
    bootFiles: [entry, ...paths.slice(0, 63)],
    overviewClip: { title: "概览", clipPath: "clip-1.mp4", durationMs: 12000 },
    climaxSlices,
  };
  const files = [entry, ...climaxSlices.flatMap((s) => [s.clipPath, s.presetPath]), ...paths].map(
    (path) => ({
      path,
      size: path.length,
      sha256: createHash("sha256").update(path).digest("hex"),
    }),
  );
  return { label: "v1", gameRevision: 1, manifest, files };
}

test("512 块上传确认：首写与重放均不统计整版，默认响应仍返回准确缺块数", async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const { db, stats } = wrapDb(f.db);
    const env = {
      ...f.env,
      DB: db,
      OBJECTS: {
        head: (...args) => f.bucket.head(...args),
        put: async (key, body, opts) =>
          f.bucket.put(key, new Uint8Array(await new Response(body).arrayBuffer()), opts),
      },
    };
    const gameId = (await f.request("POST", "/v1/games", game)).body.id;
    const versions = `/v1/games/${gameId}/versions`;
    const input = bundle();
    const version = await f.request("POST", versions, input);
    assert.equal(version.status, 201);
    const base = `${versions}/${version.body.id}`;
    const token = await f.token();
    const file = input.files.at(-1);
    const put = async (entry, query, bindings = env) => {
      const req = new Request(`https://gamewars.test${base}/blobs/${entry.sha256}${query}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/octet-stream",
          "content-length": String(entry.size),
        },
        body: Buffer.from(entry.path),
      });
      stats.prepareSql.length = 0;
      return withFixedLengthStreamShim(() => worker.fetch(req, bindings));
    };
    const counts = () => stats.prepareSql.filter((sql) => /COUNT\s*\(/i.test(sql)).length;
    const inserts = () =>
      stats.prepareSql.filter((sql) => /INSERT INTO game_blobs/i.test(sql)).length;
    for (const first of [true, false]) {
      const ack = await put(file, "?view=ack");
      assert.equal(ack.status, 204);
      assert.equal(ack.headers.get("cache-control"), "no-store");
      assert.equal(ack.headers.get("x-content-type-options"), "nosniff");
      assert.equal(await ack.text(), "");
      assert.equal(counts(), 0);
      assert.equal(inserts(), first ? 1 : 0);
      assert.equal(stats.batchCalls, 0);
      const legacy = await put(file, "");
      assert.equal(legacy.status, 200);
      assert.equal(counts(), 1);
      const body = await legacy.json();
      assert.equal(body.deduplicated, true);
      assert.equal(body.sha256, file.sha256);
      assert.equal(body.missingBlobCount, 511);
    }
    const next = input.files.at(-2);
    // 已有对象、条件写未获对象两条路径都不能仅凭声明长度登记成功。
    for (const query of ["?view=ack", ""]) {
      for (const sizes of [[1], [null, 1], [null, null]]) {
        const res = await put(next, query, {
          ...env,
          OBJECTS: {
            head: async () => {
              const size = sizes.shift();
              return size === null ? null : { size };
            },
            put: async () => null,
          },
        });
        assert.equal(res.status, 409);
        assert.equal((await res.json()).error, "BLOB_STORAGE_MISMATCH");
        assert.equal(sizes.length, 0);
        assert.equal(inserts(), 0);
      }
    }
    for (const query of ["?view=", "?view=full", "?view=ack&view=ack", "?view=ack&extra=1"]) {
      assert.equal((await put(next, query)).status, 400);
      assert.equal(inserts(), 0);
    }
    const failed = await put(next, "?view=ack", {
      ...env,
      DB: {
        prepare(sql) {
          if (!sql.includes("INSERT INTO game_blobs")) return db.prepare(sql);
          return { bind: () => ({ run: () => Promise.reject(new Error("D1_OFFLINE")) }) };
        },
      },
    });
    assert.equal(failed.status, 503);
    assert.equal((await failed.json()).error, "SERVICE_UNAVAILABLE");
    const detail = await f.request("GET", `/v1/game-versions/${version.body.id}`);
    assert.deepEqual(
      detail.body.missingBlobs,
      version.body.missingBlobs.filter((b) => b.sha256 !== file.sha256),
    );
    let heads = 0;
    const retry = await put(next, "?view=ack", {
      ...env,
      OBJECTS: {
        head: async (key) => (++heads === 1 ? null : f.bucket.head(key)),
        put: async () => null,
      },
    });
    assert.equal(retry.status, 204);
    assert.equal(heads, 2);
    assert.equal(counts(), 0);
    assert.equal(inserts(), 1);
    assert.equal((await (await put(next, "")).json()).missingBlobCount, 510);

    const send = async (entry, bytes, auth = token) => {
      const res = await f.mf.dispatchFetch(
        `http://localhost${base}/blobs/${entry.sha256}?view=ack`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${auth}`, "content-type": "application/octet-stream" },
          body: bytes,
        },
      );
      return [res.status, (await res.json()).error];
    };
    assert.deepEqual(await send(file, Buffer.from(file.path), await f.token("user:eve")), [
      404,
      "NOT_FOUND",
    ]);
    assert.deepEqual(await send(file, Buffer.from("x")), [400, "BLOB_SIZE_MISMATCH"]);
    const corrupt = input.files.at(-3);
    assert.deepEqual(await send(corrupt, Buffer.alloc(corrupt.size)), [
      400,
      "BLOB_CHECKSUM_OR_SIZE_MISMATCH",
    ]);
    const clip = input.files[1];
    assert.deepEqual(await send(clip, Buffer.from(clip.path)), [422, "INVALID_CLIP_MP4"]);
    assert.equal(await f.bucket.head(`game-blobs/${clip.sha256}`), null);
    const submit = await f.request("POST", `${base}/submit`, { revision: version.body.revision });
    assert.equal(submit.status, 409);
    assert.equal(submit.body.error, "MISSING_GAME_BLOBS");
  } finally {
    await f.dispose();
  }
});

function versionRequest(url, body, key, token) {
  return new Request(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "idempotency-key": key,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("上传视图只投影本次操作所需字段，跨视图重放复核当前版本及缺块", async () => {
  const f = await fixture();
  try {
    const gameId = (await f.request("POST", "/v1/games", game)).body.id;
    const route = `/v1/games/${gameId}/versions`;
    const input = bundle();
    const key = randomUUID();
    const create = (view, body = input, principal = "user:alice") =>
      f.request("POST", route + view, body, { key, principal });
    const view = "?view=upload";
    const compact = await create(view);
    assert.equal(compact.status, 201);
    assert.equal(compact.headers.get("cache-control"), "no-store");
    const full = await create("");
    const { id, label, state, revision, missingBlobs } = full.body;
    const projected = missingBlobs.map(({ sha256, size }) => ({ sha256, size }));
    assert.equal(projected.length, 512);
    assert.deepEqual(compact.body, { id, label, state, revision, missingBlobs: projected });
    assert.ok(JSON.stringify(compact.body).length < JSON.stringify(full.body).length / 3);
    assert.equal((await create(view, { ...input, label: "v2" })).status, 409);
    assert.equal((await create(view, input, "user:reviewer-1")).status, 404);
    const submitPath = `${route}/${id}/submit`;
    const incomplete = await f.request("POST", submitPath + view, { revision });
    assert.equal(incomplete.status, 409);
    assert.equal(incomplete.body.error, "MISSING_GAME_BLOBS");

    // 小版本含完整的入口、切片和 MP4，走真实上传与提审，不直接改库模拟通过。
    const small = bundle();
    small.label = "v2";
    small.manifest.bootFiles = [small.manifest.entry];
    small.manifest.climaxSlices = [{ ...small.manifest.climaxSlices[0], preloadFiles: [] }];
    small.files = small.files.slice(0, 3);
    const clip = syntheticMp4(12000);
    small.files[1].size = clip.length;
    small.files[1].sha256 = createHash("sha256").update(clip).digest("hex");
    // 查询在读正文前就被拒绝；用合法小包避免本地 HTTP 在大包仍发送时断开。
    for (const bad of ["?view=ack", "?view=upload&view=upload", "?view=upload&x=1"]) {
      const invalid = await create(bad, small);
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error, "INVALID_QUERY");
      const invalidSubmit = await f.request("POST", submitPath + bad, { revision });
      assert.equal(invalidSubmit.status, 400);
      assert.equal(invalidSubmit.body.error, "INVALID_QUERY");
    }
    const smallKey = randomUUID();
    const created = await f.request("POST", route, small, { key: smallKey });
    assert.equal(created.status, 201);
    const versionPath = `${route}/${created.body.id}`;
    const token = await f.token();
    for (const file of small.files) {
      const res = await f.mf.dispatchFetch(
        `http://localhost${versionPath}/blobs/${file.sha256}?view=ack`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
          body: file.path.endsWith(".mp4") ? clip : Buffer.from(file.path),
        },
      );
      assert.equal(res.status, 204);
    }
    assert.equal((await create(view)).body.missingBlobs.length, 510);
    const submitKey = randomUUID();
    const submit = (query, principal = "user:alice") =>
      f.request(
        "POST",
        `${versionPath}/submit${query}`,
        { revision: created.body.revision },
        { key: submitKey, principal },
      );
    const entry = small.files[0];
    const storageKey = `game-blobs/${entry.sha256}`;
    await f.bucket.put(storageKey, "x");
    for (const query of [view, ""]) {
      const failed = await submit(query);
      assert.equal(failed.status, 409);
      assert.equal(failed.body.error, "MISSING_GAME_BLOBS");
    }
    await f.bucket.put(storageKey, Buffer.from(entry.path));
    const ack = await submit(view);
    assert.equal(ack.status, 200);
    assert.deepEqual(ack.body, {
      id: created.body.id,
      label: "v2",
      state: "pending_review",
      revision: 2,
    });
    const replay = await submit("");
    assert.equal(replay.status, 200);
    assert.equal(replay.body.climaxSlices.length, 1);
    assert.deepEqual((await submit(view)).body, ack.body);
    assert.equal((await submit(view, "user:eve")).status, 404);
    const current = await f.request("POST", route + view, small, { key: smallKey });
    assert.deepEqual(current.body, { ...ack.body, missingBlobs: [] });
  } finally {
    await f.dispose();
  }
});

test("512 块版本：详情只编码一次，重放复核当前缺块而不重发条件写入", async (t) => {
  const f = await fixture();
  const OriginalResponse = globalThis.Response;
  try {
    const worker = await hostWorker();
    const created = await f.request("POST", "/v1/games", game);
    assert.equal(created.status, 201);
    const gameId = created.body.id;
    const url = `https://gamewars.test/v1/games/${gameId}/versions`;
    const input = bundle();
    assert.ok(Buffer.byteLength(JSON.stringify(input)) < 256 * 1024);
    const key = randomUUID();
    const token = await f.token();
    let stats;
    const db = {
      prepare: (sql) => f.db.prepare(sql),
      async batch(stmts) {
        const results = await f.db.batch(stmts);
        const row = results[0].results[0];
        if (row?.slices_json && row.current_game_revision) {
          stats.detailBytes = Buffer.byteLength(JSON.stringify(row));
          stats.manifest = "manifest_json" in row;
          stats.columns = Object.keys(row).length;
        } else {
          stats.writeBatchStatements += stmts.length;
        }
        return results;
      },
    };
    globalThis.Response = class extends OriginalResponse {
      static json(value, init) {
        const response = OriginalResponse.json(value, init);
        if (Array.isArray(value?.missingBlobs)) {
          stats.encodes++;
          const read = response.json.bind(response);
          response.json = () => {
            stats.parses++;
            return read();
          };
        }
        return response;
      }
    };
    const post = async (body = input, requestKey = key, auth = token) => {
      stats = { encodes: 0, parses: 0, writeBatchStatements: 0 };
      const req = versionRequest(url, body, requestKey, auth);
      const res = await worker.fetch(req, { ...f.env, DB: db });
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      const raw = await res.text();
      return { status: res.status, body: JSON.parse(raw), stats, bytes: Buffer.byteLength(raw) };
    };
    const first = await post();
    assert.equal(first.status, 201);
    assert.equal(first.body.missingBlobs.length, 512);
    assert.equal(first.body.fileCount, 512);
    assert.deepEqual(first.body.overviewClip, input.manifest.overviewClip);
    assert.deepEqual(first.body.bootFiles, input.manifest.bootFiles);
    assert.equal(first.body.climaxSlices.length, 3);
    const route = `/v1/game-versions/${first.body.id}`;
    for (const principal of ["user:alice", "user:reviewer-1"]) {
      const detail = await f.request("GET", route, undefined, { principal });
      assert.equal(detail.status, 200);
      assert.deepEqual(detail.body, first.body);
    }
    assert.equal((await f.request("GET", route, undefined, { principal: "user:eve" })).status, 404);
    const file = input.files.at(-1);
    const upload = await f.mf.dispatchFetch(
      `http://localhost/v1/games/${gameId}/versions/${first.body.id}/blobs/${file.sha256}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
        body: Buffer.from(file.path),
      },
    );
    assert.equal(upload.status, 200);
    assert.equal((await upload.json()).deduplicated, false);
    const replay = await post();
    assert.equal(replay.status, 201);
    assert.deepEqual(replay.body, {
      ...first.body,
      missingBlobs: first.body.missingBlobs.filter((b) => b.sha256 !== file.sha256),
    });
    assert.equal(replay.body.missingBlobs.length, 511);
    const conflict = await post({ ...input, label: "v2" });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, "IDEMPOTENCY_CONFLICT");
    assert.equal((await post(input, key, await f.token("user:eve"))).status, 404);
    const otherKey = randomUUID();
    for (let i = 0; i < 2; i++) {
      const duplicate = await post(input, otherKey);
      assert.equal(duplicate.status, 409);
      assert.equal(duplicate.body.error, "VERSION_CONFLICT");
    }
    t.diagnostic(`create: ${first.bytes} B, ${JSON.stringify(first.stats)}`);
    t.diagnostic(`replay: ${replay.bytes} B, ${JSON.stringify(replay.stats)}`);
    t.diagnostic(`key conflict: ${JSON.stringify(conflict.stats)}`);
    for (const { stats: cost } of [first, replay]) {
      assert.equal(cost.encodes, 1);
      assert.equal(cost.parses, 0);
      assert.equal(cost.manifest, false);
    }
    assert.ok(first.stats.writeBatchStatements > 0);
    assert.equal(replay.stats.writeBatchStatements, 0);
    assert.equal(conflict.stats.writeBatchStatements, 0);
  } finally {
    globalThis.Response = OriginalResponse;
    await f.dispose();
  }
});

test("同键并发首写只创建一个版本；重试仍受当前权限和发布状态约束", async () => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const created = await f.request("POST", "/v1/games", game);
    assert.equal(created.status, 201);
    const gameId = created.body.id;
    const path = `/v1/games/${gameId}/versions`;
    const token = await f.token();
    const input = bundle();
    input.files = input.files.slice(0, 7);
    input.manifest.bootFiles = [input.manifest.entry];
    for (const slice of input.manifest.climaxSlices) slice.preloadFiles = [slice.presetPath];

    async function race(label, otherLabel) {
      const key = randomUUID();
      const gate = Promise.withResolvers();
      let timeout;
      let writers = 0;
      const db = {
        prepare: (sql) => f.db.prepare(sql),
        async batch(stmts) {
          // 在两边都查不到回执之后才允许写入，不依赖请求碰巧同时抵达。
          if (stmts.length > 2) {
            if (++writers === 1) {
              timeout = setTimeout(() => gate.reject(new Error("Missing concurrent write")), 5000);
            } else gate.resolve();
            await gate.promise;
          }
          return f.db.batch(stmts);
        },
      };
      const post = async (label) => {
        const url = `https://gamewars.test${path}`;
        const req = versionRequest(url, { ...input, label }, key, token);
        const res = await worker.fetch(req, { ...f.env, DB: db });
        return { status: res.status, body: await res.json() };
      };
      try {
        const pair = await Promise.all([post(label), post(otherLabel)]);
        assert.equal(writers, 2);
        const [winner, second] = pair.sort((a, b) => a.status - b.status);
        assert.equal(winner.status, 201);
        if (label === otherLabel) assert.deepEqual(second, winner);
        else {
          assert.equal(second.status, 409);
          assert.equal(second.body.error, "IDEMPOTENCY_CONFLICT");
        }
        return { key, version: winner.body };
      } finally {
        clearTimeout(timeout);
      }
    }

    const { key, version } = await race("v1", "v1");
    await race("v2", "v3");
    const counts = await f.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM game_versions) AS versions,
                (SELECT COUNT(*) FROM game_events WHERE action = 'version_created') AS events`,
      )
      .first();
    assert.deepEqual(counts, { versions: 2, events: 2 });

    const verifiedSliceIds = input.manifest.climaxSlices.map((s) => s.id);
    const publication = { id: randomUUID(), state: "published", revision: 2 };
    await f.db.batch([
      f.db
        .prepare(
          `UPDATE game_versions SET state = 'approved', revision = 3, reviewer = 'user:reviewer-1',
             review_decision = 'approved', review_reason = '检查通过', verified_slices_json = ? WHERE id = ?`,
        )
        .bind(JSON.stringify(verifiedSliceIds), version.id),
      f.db
        .prepare(
          `INSERT INTO game_publications
           (id, game_id, version_id, version_revision, state, revision, published_at, updated_at)
           VALUES (?, ?, ?, 3, 'published', 2, 1, 1)`,
        )
        .bind(publication.id, gameId, version.id),
    ]);
    const replay = () => f.request("POST", path, input, { key, token });
    const current = await replay();
    assert.equal(current.status, 201);
    assert.deepEqual(current.body, {
      ...version,
      state: "approved",
      revision: 3,
      reviewer: "user:reviewer-1",
      reviewDecision: "approved",
      reviewReason: "检查通过",
      verifiedSliceIds,
      publication,
    });
    await f.db.prepare("UPDATE games SET state = 'closed' WHERE id = ?").bind(gameId).run();
    assert.equal((await replay()).status, 404);
  } finally {
    await f.dispose();
  }
});
