import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";

const game = {
  slug: "manifest-validation",
  title: "清单校验",
  summary: "校验启动与切片预载预算",
  orientation: "landscape",
  controls: ["touch"],
};

function bundle() {
  const entry = "index.html";
  const base = ".../.assets/boot.BIN";
  const preset = "preset.json";
  const extra = "extra.bin";
  const clip = "clip.mp4";
  const slice = {
    id: "slice-1",
    title: "场景一",
    loadoutTags: ["武器"],
    clipPath: clip,
    durationMs: 12000,
    presetPath: preset,
    preloadFiles: [extra, entry, base, extra, preset],
  };
  const manifest = {
    ...game,
    schemaVersion: 1,
    entry,
    bootFiles: [base, base],
    climaxSlices: [slice, { ...slice, id: "slice-2", preloadFiles: [preset, base] }],
  };
  const files = [entry, base, preset, extra, clip].map((path, i) => ({
    path,
    size: path === extra ? 26_214_400 - 6 : i + 1,
    sha256: String(i).repeat(64),
  }));
  return { label: "v1", gameRevision: 1, manifest, files };
}

test("切片预算按路径独立去重，保留声明顺序，不将隐式入口写入启动列表", async () => {
  const f = await fixture();
  try {
    const id = (await f.request("POST", "/v1/games", game)).body.id;
    const create = (input) => f.request("POST", `/v1/games/${id}/versions`, input);
    const over = bundle();
    over.files[3].size++;
    assert.equal((await create(over)).body.error, "SLICE_PRELOAD_BUDGET_EXCEEDED");
    const input = bundle();
    assert.equal((await create(input)).status, 201);
    const row = await f.db
      .prepare("SELECT manifest_json FROM game_versions WHERE game_id=?")
      .bind(id)
      .first();
    const stored = JSON.parse(row.manifest_json);
    assert.deepEqual(stored.bootFiles, [".../.assets/boot.BIN"]);
    assert.deepEqual(
      stored.climaxSlices.map((s) => s.preloadBytes),
      [26_214_400, 6],
    );
    assert.deepEqual(stored.climaxSlices[0].preloadFiles, [
      "extra.bin",
      "index.html",
      ".../.assets/boot.BIN",
      "preset.json",
    ]);
  } finally {
    await f.dispose();
  }
});

test("文件表未命中时仍区分非法路径、错误类型和缺失引用", async () => {
  const f = await fixture();
  try {
    const id = (await f.request("POST", "/v1/games", game)).body.id;
    const input = bundle();
    const error = async (path) => {
      input.manifest.climaxSlices[0].presetPath = path;
      return (await f.request("POST", `/v1/games/${id}/versions`, input)).body.error;
    };
    for (const path of [
      null,
      "/a.json",
      "a/",
      "a//b.json",
      "./a.json",
      "a/../b.json",
      "a/.",
      "a/..",
      "a\\b.json",
      "a%2fb.json",
      "a.json\n",
      `${"a".repeat(176)}.json`,
    ]) {
      assert.equal(await error(path), "INVALID_GAME_FILE_PATH", String(path));
    }
    assert.equal(await error("clip.mp4"), "INVALID_GAME_MANIFEST_REF");
    assert.equal(await error("missing.bin"), "INVALID_GAME_MANIFEST_REF");
    assert.equal(await error(`${"a".repeat(175)}.json`), "MISSING_REFERENCED_GAME_FILE");
  } finally {
    await f.dispose();
  }
});
