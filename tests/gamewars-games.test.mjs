import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { inspectMp4BufferDurationMs, packGameDirectory } from "../scripts/pack-game.mjs";
import { artifactRoot } from "../scripts/source-scope.mjs";
import { fixture } from "./fixture.mjs";

export function syntheticMp4(durationMs, timescale = 1000) {
  const ftyp = Buffer.alloc(20);
  ftyp.writeUInt32BE(20, 0);
  ftyp.write("ftypisom", 4, "ascii");
  ftyp.writeUInt32BE(0, 12);
  ftyp.write("isom", 16, "ascii");

  const mdat = Buffer.alloc(24);
  mdat.writeUInt32BE(24, 0);
  mdat.write("mdat", 4, "ascii");

  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload[0] = 0;
  mvhdPayload.writeUInt32BE(timescale, 12);
  mvhdPayload.writeUInt32BE(Math.round((durationMs * timescale) / 1000), 16);

  const mvhd = Buffer.alloc(8 + mvhdPayload.length);
  mvhd.writeUInt32BE(mvhd.length, 0);
  mvhd.write("mvhd", 4, "ascii");
  mvhdPayload.copy(mvhd, 8);

  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write("moov", 4, "ascii");
  mvhd.copy(moov, 8);

  return Buffer.concat([ftyp, mdat, moov]);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function buildTestGameBlobs({ secondSlice = true, clipDurationMs = 12_000 } = {}) {
  const html = Buffer.from("<!doctype html><script src='./game.js'></script>");
  const js = Buffer.from("console.log('gamewars-ready');");
  const preset1 = Buffer.from(JSON.stringify({ weapon: "dual-thunder" }));
  const preset2 = Buffer.from(JSON.stringify({ weapon: "quad-drones" }));
  const clipOverview = syntheticMp4(12_000);
  const clip1 = syntheticMp4(clipDurationMs);
  const clip2 = syntheticMp4(11_500);

  const rawMap = new Map([
    ["index.html", html],
    ["game.js", js],
    ["clips/overview.mp4", clipOverview],
    ["clips/slice-1.mp4", clip1],
    ["slices/slice-1.json", preset1],
  ]);
  if (secondSlice) {
    rawMap.set("clips/slice-2.mp4", clip2);
    rawMap.set("slices/slice-2.json", preset2);
  }

  const files = [];
  const bySha = new Map();
  for (const [p, buf] of rawMap) {
    const hash = sha256(buf);
    files.push({ path: p, sha256: hash, size: buf.length });
    bySha.set(hash, buf);
  }

  const climaxSlices = [
    {
      id: "boss-thunder",
      title: "狂暴机械龙 · 雷鸣双刀",
      loadoutTags: ["传说雷鸣双刀", "无限瞬步芯片"],
      clipPath: "clips/slice-1.mp4",
      durationMs: Math.min(15_000, Math.max(10_000, clipDurationMs)),
      preloadFiles: ["slices/slice-1.json"],
      presetPath: "slices/slice-1.json",
    },
  ];
  if (secondSlice) {
    climaxSlices.push({
      id: "siege-drones",
      title: "防空甲板 · 四联浮游炮",
      loadoutTags: ["四联激光浮游炮", "时间缓速力场"],
      clipPath: "clips/slice-2.mp4",
      durationMs: 11_500,
      preloadFiles: ["slices/slice-2.json"],
      presetPath: "slices/slice-2.json",
    });
  }

  const manifest = {
    schemaVersion: 1,
    slug: "sky-blade-test",
    title: "浮空刃城测试版",
    summary: "爽点直达双切片验证",
    orientation: "landscape",
    controls: ["touch", "keyboard"],
    entry: "index.html",
    bootFiles: ["index.html", "game.js"],
    overviewClip: {
      title: "世界观概览",
      clipPath: "clips/overview.mp4",
      durationMs: 12_000,
    },
    climaxSlices,
  };

  return { manifest, files, bySha };
}

async function putBlob(f, gameId, verId, hash, bytes, principal = "user:alice") {
  const token = await f.token(principal);
  const res = await f.mf.dispatchFetch(
    `http://localhost/v1/games/${gameId}/versions/${verId}/blobs/${hash}`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "content-length": String(bytes.length),
      },
      body: bytes,
    },
  );
  return { status: res.status, body: await res.json() };
}

test("pack:game 校验 gamewars.game.json 与 10–15s MP4 二进制容器", async () => {
  assert.equal(inspectMp4BufferDurationMs(syntheticMp4(12_300)), 12_300);
  assert.throws(
    () => inspectMp4BufferDurationMs(syntheticMp4(8_500)),
    /CLIP_DURATION_OUT_OF_RANGE/,
  );
  assert.throws(
    () => inspectMp4BufferDurationMs(syntheticMp4(16_200)),
    /CLIP_DURATION_OUT_OF_RANGE/,
  );
  assert.throws(
    () => inspectMp4BufferDurationMs(Buffer.from("not-a-valid-mp4-container-payload")),
    /INVALID_CLIP_MP4/,
  );

  const sampleDir = await mkdtemp(path.join(artifactRoot, "gamewars-pack-test-"));
  await mkdir(path.join(sampleDir, "clips"), { recursive: true });
  await mkdir(path.join(sampleDir, "slices"), { recursive: true });
  const bundle = buildTestGameBlobs({ secondSlice: false });
  await writeFile(path.join(sampleDir, "gamewars.game.json"), JSON.stringify(bundle.manifest));
  for (const file of bundle.files) {
    await writeFile(path.join(sampleDir, file.path), bundle.bySha.get(file.sha256));
  }
  const packed = await packGameDirectory(sampleDir);
  assert.equal(packed.manifest.slug, "sky-blade-test");
  assert.equal(packed.sliceSummaries.length, 1);
  assert.ok(packed.sliceSummaries[0].preloadBytes <= 26_214_400);
});

test("分片游戏完整闭环：去重上传、爽点全覆盖审核、沙箱 CSP、Range 206、版本覆盖边缘缓存失效与即时下架", async () => {
  const f = await fixture({ textEnv: { PUBLIC_EDGE_CACHE_SECONDS: "60" } });
  try {
    const created = await f.request("POST", "/v1/games", {
      slug: "sky-blade-test",
      title: "浮空刃城测试版",
      summary: "爽点直达双切片验证",
      orientation: "landscape",
      controls: ["touch", "keyboard"],
    });
    assert.equal(created.status, 201);
    const gameId = created.body.id;

    const bundle = buildTestGameBlobs();
    for (let extraIdx = 0; extraIdx < 18; extraIdx++) {
      const extraBytes = Buffer.from(`/* extra-chunk-${extraIdx} */\n`);
      const extraSha = createHash("sha256").update(extraBytes).digest("hex");
      bundle.files.push({
        path: `chunks/stage-${String(extraIdx).padStart(2, "0")}.js`,
        sha256: extraSha,
        size: extraBytes.length,
      });
      bundle.bySha.set(extraSha, extraBytes);
    }
    const ver = await f.request("POST", `/v1/games/${gameId}/versions`, {
      label: "v1.0.0",
      gameRevision: created.body.revision,
      manifest: bundle.manifest,
      files: bundle.files,
    });
    assert.equal(ver.status, 201);
    const verId = ver.body.id;
    assert.equal(ver.body.missingBlobs.length, bundle.bySha.size);
    assert.deepEqual(
      ver.body.climaxSlices,
      bundle.manifest.climaxSlices.map((slice) => {
        const paths = new Set([
          bundle.manifest.entry,
          ...bundle.manifest.bootFiles,
          slice.presetPath,
          ...slice.preloadFiles,
        ]);
        const preloadBytes = bundle.files
          .filter((file) => paths.has(file.path))
          .reduce((sum, file) => sum + file.size, 0);
        return { ...slice, preloadBytes };
      }),
    );

    for (const [hash, bytes] of bundle.bySha) {
      const uploaded = await putBlob(f, gameId, verId, hash, bytes);
      assert.equal(uploaded.status, 200);
      assert.equal(uploaded.body.deduplicated, false);
    }
    // 重复上传同一块直接命中去重
    const firstHash = [...bundle.bySha.keys()][0];
    const dedup = await putBlob(f, gameId, verId, firstHash, bundle.bySha.get(firstHash));
    assert.equal(dedup.status, 200);
    assert.equal(dedup.body.deduplicated, true);

    const submitted = await f.request("POST", `/v1/games/${gameId}/versions/${verId}/submit`, {
      revision: ver.body.revision,
    });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.state, "pending_review");

    // 禁止自审
    const selfReview = await f.request(
      "POST",
      `/v1/game-versions/${verId}/review`,
      {
        revision: submitted.body.revision,
        decision: "approved",
        reason: "self",
        verifiedSliceIds: ["boss-thunder", "siege-drones"],
      },
      { principal: "user:alice" },
    );
    assert.equal(selfReview.status, 403);

    // 签发预览能力票据
    const ticketRes = await f.request(
      "POST",
      `/v1/game-versions/${verId}/preview-tickets`,
      undefined,
      { principal: "user:reviewer-1" },
    );
    assert.equal(ticketRes.status, 201);
    const previewHtml = await f.request("GET", ticketRes.body.entryUrl, undefined, { token: null });
    assert.equal(previewHtml.status, 200);
    assert.match(
      previewHtml.headers.get("content-security-policy") ?? "",
      /^sandbox allow-scripts;/,
    );
    const previewMp4 = await f.request(
      "GET",
      `${ticketRes.body.basePath}/clips/slice-1.mp4`,
      undefined,
      { token: null },
    );
    assert.equal(previewMp4.status, 200);
    assert.equal(previewMp4.headers.get("referrer-policy"), "no-referrer");
    assert.equal(previewMp4.headers.get("x-robots-tag"), "noindex, nofollow");

    // 漏验爽点拒绝批准
    const partialReview = await f.request(
      "POST",
      `/v1/game-versions/${verId}/review`,
      {
        revision: submitted.body.revision,
        decision: "approved",
        reason: "只测了一个切片",
        verifiedSliceIds: ["boss-thunder"],
      },
      { principal: "user:reviewer-1" },
    );
    assert.equal(partialReview.status, 422);
    assert.equal(partialReview.body.error, "SLICE_VERIFICATION_REQUIRED");

    const approved = await f.request(
      "POST",
      `/v1/game-versions/${verId}/review`,
      {
        revision: submitted.body.revision,
        decision: "approved",
        reason: "两个爽点实机首帧与短片完全一致",
        verifiedSliceIds: ["boss-thunder", "siege-drones"],
      },
      { principal: "user:reviewer-1" },
    );
    assert.equal(approved.status, 200);
    assert.equal(approved.body.state, "approved");

    const published = await f.request("POST", `/v1/game-versions/${verId}/publish`, {
      revision: approved.body.revision,
    });
    assert.equal(published.status, 200);
    const pubId = published.body.id;

    const feed = await f.request("GET", "/v1/games/feed?limit=10", undefined, { token: null });
    assert.equal(feed.status, 200);
    assert.equal(feed.body.items.length, 1);
    assert.equal(feed.body.items[0].publicationId, pubId);
    assert.equal(feed.body.items[0].files.length, bundle.files.length);
    assert.deepEqual(
      feed.body.items[0].files.find((x) => x.path === "index.html"),
      bundle.files.find((x) => x.path === "index.html"),
    );

    const cardsUrl = "/v1/games/feed?limit=10&view=cards";
    const cards = await f.request("GET", cardsUrl, undefined, {
      token: null,
      headers: { "if-none-match": feed.headers.get("etag") },
    });
    assert.equal(cards.status, 200);
    const expected = { ...feed.body.items[0] };
    delete expected.files;
    assert.deepEqual(cards.body, { items: [expected], nextAfter: null });
    const unchanged = await f.request("GET", cardsUrl, undefined, {
      token: null,
      headers: { "if-none-match": cards.headers.get("etag") },
    });
    assert.equal(unchanged.status, 304);

    // 核验 0002 / 0003 热点复合与覆盖索引存在，且单作品详情 / 社交公开接口支持 ETag 304 零载荷协商
    const idxRow = await f.db
      .prepare(
        "SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name IN ('game_creator_follows_creator', 'games_owner_active_created', 'game_version_files_feed_cover', 'game_publications_published_cover')",
      )
      .first();
    assert.equal(idxRow.n, 4);

    const itemRes = await f.request("GET", `/v1/games/feed/${pubId}`, undefined, { token: null });
    assert.equal(itemRes.status, 200);
    const itemEtag = itemRes.headers.get("etag");
    assert.ok(itemEtag);
    const item304 = await f.request("GET", `/v1/games/feed/${pubId}`, undefined, {
      token: null,
      headers: { "if-none-match": itemEtag },
    });
    assert.equal(item304.status, 304);
    const getCard = () =>
      f.request("GET", `/v1/games/feed/${pubId}?view=cards`, undefined, { token: null });
    const firstCard = await getCard();
    assert.equal(firstCard.status, 200);
    assert.equal(firstCard.body.label, itemRes.body.label);
    assert.ok(!("files" in firstCard.body));
    assert.equal((await getCard()).headers.get("x-traffic-cache"), "HIT");

    const socRes = await f.request("GET", `/v1/games/feed/${pubId}/social`, undefined, {
      token: null,
    });
    assert.equal(socRes.status, 200);
    const soc304 = await f.request("GET", `/v1/games/feed/${pubId}/social`, undefined, {
      token: null,
      headers: { "if-none-match": socRes.headers.get("etag") },
    });
    assert.equal(soc304.status, 304);

    // 在架作品请求不存在的子文件返回 404 GAME_FILE_NOT_FOUND（区别于下架 410）
    const missingSub = await f.request(
      "GET",
      `/v1/games/play/${pubId}/missing-asset.png`,
      undefined,
      { token: null },
    );
    assert.equal(missingSub.status, 404);
    assert.equal(missingSub.body.error, "GAME_FILE_NOT_FOUND");

    // 检验沙箱头、GameWars SHA256 头、POP 边缘不可变块缓存（MISS -> HIT）与 Range 206
    const entryRes = await f.request("GET", `/v1/games/play/${pubId}/index.html`, undefined, {
      token: null,
    });
    assert.equal(entryRes.status, 200);
    assert.equal(entryRes.headers.get("x-gamewars-blob-cache"), "MISS");
    assert.ok(entryRes.headers.get("x-gamewars-content-sha256"));
    assert.match(entryRes.headers.get("content-security-policy") ?? "", /^sandbox allow-scripts;/);

    const entryHitRes = await f.request("GET", `/v1/games/play/${pubId}/index.html`, undefined, {
      token: null,
    });
    assert.equal(entryHitRes.status, 200);
    assert.equal(entryHitRes.headers.get("x-gamewars-blob-cache"), "HIT");
    assert.match(
      entryHitRes.headers.get("content-security-policy") ?? "",
      /^sandbox allow-scripts;/,
    );

    const rangeRes = await f.mf.dispatchFetch(
      `http://localhost/v1/games/play/${pubId}/clips/slice-1.mp4`,
      { headers: { range: "bytes=0-19" } },
    );
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 20);

    // 即时下架后回源立即返回 410 PUBLICATION_UNLISTED，通知五端客户端即时熔断剔除本地缓存
    const unlisted = await f.request("POST", `/v1/game-publications/${pubId}/unlist`, {
      revision: published.body.revision,
    });
    assert.equal(unlisted.status, 200);
    const revokedPlay = await f.request("GET", `/v1/games/play/${pubId}/index.html`, undefined, {
      token: null,
    });
    assert.equal(revokedPlay.status, 410);
    assert.equal(revokedPlay.body.error, "PUBLICATION_UNLISTED");
    // 验证开启 PUBLIC_EDGE_CACHE_SECONDS 时，同款游戏覆盖上架 v2.0.0 会同步失效 /v1/games/feed/:pubId 边缘缓存
    const ownerGames = await f.request("GET", "/v1/me/games");
    assert.equal(ownerGames.status, 200);
    const v2Created = await f.request("POST", `/v1/games/${gameId}/versions`, {
      label: "v2.0.0",
      gameRevision: ownerGames.body.items[0].revision,
      manifest: bundle.manifest,
      files: bundle.files,
    });
    assert.equal(v2Created.status, 201);
    assert.equal(v2Created.body.missingBlobs.length, 0);
    const v2Submitted = await f.request(
      "POST",
      `/v1/games/${gameId}/versions/${v2Created.body.id}/submit`,
      { revision: 1 },
    );
    assert.equal(v2Submitted.status, 200);
    const v2Approved = await f.request(
      "POST",
      `/v1/game-versions/${v2Created.body.id}/review`,
      {
        revision: v2Submitted.body.revision,
        decision: "approved",
        reason: "v2 爽点一致",
        verifiedSliceIds: ["boss-thunder", "siege-drones"],
      },
      { principal: "user:reviewer-1" },
    );
    assert.equal(v2Approved.status, 200);
    const v2Published = await f.request("POST", `/v1/game-versions/${v2Created.body.id}/publish`, {
      revision: v2Approved.body.revision,
    });
    assert.equal(v2Published.status, 200);
    assert.equal(v2Published.body.id, pubId);

    const freshAfterV2 = await f.request("GET", `/v1/games/feed/${pubId}`, undefined, {
      token: null,
    });
    assert.equal(freshAfterV2.status, 200);
    assert.equal(freshAfterV2.headers.get("x-traffic-cache"), "MISS");
    assert.equal(freshAfterV2.body.label, "v2.0.0");
    const hitAfterV2 = await f.request("GET", `/v1/games/feed/${pubId}`, undefined, {
      token: null,
    });
    assert.equal(hitAfterV2.status, 200);
    assert.equal(hitAfterV2.headers.get("x-traffic-cache"), "HIT");
    const updatedCard = await getCard();
    assert.equal(updatedCard.headers.get("x-traffic-cache"), "MISS");
    assert.equal(updatedCard.body.label, "v2.0.0");
    assert.equal((await getCard()).headers.get("x-traffic-cache"), "HIT");

    // 再次下架后边缘缓存与回源同步失效
    const unlistedV2 = await f.request("POST", `/v1/game-publications/${pubId}/unlist`, {
      revision: v2Published.body.revision,
    });
    assert.equal(unlistedV2.status, 200);
    assert.equal((await getCard()).status, 404);
    assert.equal(
      (await f.request("GET", `/v1/games/feed/${pubId}`, undefined, { token: null })).status,
      404,
    );
    assert.equal(
      (await f.request("GET", "/v1/games/feed?limit=10", undefined, { token: null })).body.items
        .length,
      0,
    );
  } finally {
    await f.dispose();
  }
});
