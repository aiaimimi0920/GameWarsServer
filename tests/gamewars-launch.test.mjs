import assert from "node:assert/strict";
import test from "node:test";
import { setCredential, setSession } from "../src/web/api.client.js";
import {
  attachGameWarsHostBridge,
  buildClipDeck,
  GAMEWARS_BRIDGE_PROTOCOL,
} from "../src/web/game-bridge.client.js";
import { fixture } from "./fixture.mjs";
import {
  makeExecCtx,
  makeMemoryEdgeCache,
  seedPublishedWithHtml,
  withMockCaches,
} from "./perf-harness.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("概览按默认切片并行取预设，握手不重取，切换 iframe 不复用旧响应", async () => {
  const clip = buildClipDeck({
    overviewClip: { title: "概览" },
    defaultSliceId: "boss",
    climaxSlices: [
      { id: "intro", presetUrl: "/intro.json" },
      { id: "boss", presetUrl: "/boss.json", loadoutTags: ["双刀"] },
    ],
  })[0];
  assert.equal(clip.presetUrl, "/boss.json");
  assert.deepEqual(clip.loadoutTags, ["双刀"]);
  const { window, document, fetch } = globalThis;
  let receive;
  const requests = [];
  const messages = [];
  const makeFrame = () => ({ contentWindow: { postMessage: (message) => messages.push(message) } });
  globalThis.window = {
    addEventListener: (_, fn) => {
      receive = fn;
    },
  };
  globalThis.document = { hidden: false };
  globalThis.fetch = (url, options) => {
    const gate = Promise.withResolvers();
    requests.push({ url, options, finish: (data) => gate.resolve(Response.json(data)) });
    return gate.promise;
  };
  try {
    const active = { ...clip, mode: "slice", iframe: makeFrame() };
    const bridge = attachGameWarsHostBridge({ getSession: () => active });
    const hello = () =>
      receive({
        source: active.iframe.contentWindow,
        data: { protocol: GAMEWARS_BRIDGE_PROTOCOL, type: "gamewars:sdk-hello" },
      });
    bridge.prepareLaunch();
    assert.equal(requests.length, 1, "启动 iframe 即取预设，无需等 SDK");
    assert.equal(requests[0].url, "/boss.json");
    assert.equal(requests[0].options.credentials, "omit");
    const stale = hello();
    assert.equal(requests.length, 1);
    bridge.resetSession();
    assert.ok(requests[0].options.signal.aborted);
    active.iframe = makeFrame();
    bridge.prepareLaunch();
    requests[0].finish({ level: 1 });
    await stale;
    assert.equal(messages.length, 0);
    requests[1].finish({ level: 2 });
    await hello();
    assert.equal(requests.length, 2);
    assert.deepEqual(messages[0].context.preset, { level: 2 });
    bridge.resetSession();
    active.iframe = makeFrame();
    active.mode = "full";
    bridge.prepareLaunch();
    await hello();
    assert.equal(requests.length, 2, "完整模式不加载爽点预设");
    assert.equal(messages.at(-2).context.preset, null);
    bridge.resetSession();
    active.iframe = makeFrame();
    active.mode = "slice";
    const lazy = hello();
    assert.equal(requests.length, 3, "审核入口仍可按需取预设");
    requests[2].finish({ preview: true });
    await lazy;
    assert.deepEqual(messages.at(-2).context.preset, { preview: true });
  } finally {
    Object.assign(globalThis, { window, document, fetch });
  }
});

test("启动只读一次当前身份的 progress，空档、失败、换号与显式加载分开处理", async () => {
  const { window, document, fetch } = globalThis;
  const requests = [],
    messages = [];
  let receive;
  globalThis.window = {
    addEventListener: (_, fn) => {
      receive = fn;
    },
  };
  globalThis.document = { hidden: false };
  globalThis.fetch = (url, options) => {
    const gate = Promise.withResolvers();
    requests.push({
      url,
      options,
      finish: (body, status = 200) => gate.resolve(Response.json(body, { status })),
    });
    return gate.promise;
  };
  const active = { gameId: "g", mode: "full", allowCloudSave: true };
  const bridge = attachGameWarsHostBridge({ getSession: () => active });
  function start() {
    bridge.resetSession();
    active.iframe = { contentWindow: { postMessage: (message) => messages.push(message) } };
    return bridge.prepareLaunch();
  }
  const send = (type = "gamewars:sdk-hello", extra = {}) =>
    receive({
      source: active.iframe.contentWindow,
      data: { protocol: GAMEWARS_BRIDGE_PROTOCOL, type, ...extra },
    });
  const init = () => messages.at(-2).context;
  const empty = { slot: "progress", revision: 0, data: null };
  const existing = { slot: "progress", revision: 4, data: { score: 30 } };
  try {
    setSession("a".repeat(64));
    start();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/v1/me/games/g/saves/progress");
    assert.equal(requests[0].options.cache, "no-store");
    const hello = send();
    assert.equal(requests.length, 1);
    requests[0].finish(empty);
    await hello;
    assert.equal(init().initialSaveSlot, "progress");
    assert.equal(init().initialSave, null);
    const manual = send("gamewars:load", {
      reqId: "read",
      sessionId: init().sessionId,
      slot: "progress",
    });
    assert.equal(requests.length, 2);
    requests.at(-1).finish(existing);
    await manual;
    assert.deepEqual(messages.at(-1).data, existing.data);

    for (const [body, status] of [
      [{}, 503],
      [{ ...empty, slot: "other" }, 200],
      [{ ...empty, revision: -1 }, 200],
    ]) {
      start();
      requests.at(-1).finish(body, status);
      await send();
      assert.equal(init().initialSaveSlot, null);
      assert.equal(init().initialSave, null);
    }
    active.mode = "slice";
    active.presetUrl = "/preset.json";
    const old = start();
    const waiting = send();
    requests.at(-1).finish(existing);
    await old.save;
    setSession("b".repeat(64));
    requests.at(-2).finish({ scene: "boss" });
    await waiting;
    assert.equal(init().initialSave, null, "预设等待期间换号，不得带出上个账号的数据");
    assert.equal(init().initialSaveSlot, null);
    active.mode = "full";
    start();
    const abandoned = requests.at(-1);
    bridge.clearSaves();
    assert.ok(abandoned.options.signal.aborted);
    abandoned.finish(existing);
    start();
    requests.at(-1).finish(existing);
    await send();
    assert.deepEqual(init().initialSave, existing.data);
    assert.equal(init().initialSaveSlot, "progress");
    const sessionId = init().sessionId;
    const write = send("gamewars:save", {
      reqId: "write",
      sessionId: init().sessionId,
      data: { score: 42 },
    });
    assert.equal(requests.at(-1).options.method, "PUT");
    assert.equal(JSON.parse(requests.at(-1).options.body).expectedRevision, 4);
    requests.at(-1).finish({ revision: 5 });
    await write;
    const save = () => send("gamewars:save", { reqId: "save", sessionId, slot: "other", data: 9 });
    const invalid = save();
    assert.equal(requests.at(-1).url, "/v1/me/games/g/saves/other?view=revision");
    requests.at(-1).finish(existing);
    await invalid;
    assert.equal(messages.at(-1).error, "INVALID_SAVE_REVISION");
    for (const reply of [
      { slot: "other", revision: 7 },
      { slot: "other", revision: 8, data: 1 },
    ]) {
      const pending = save();
      assert.equal(requests.at(-1).url, "/v1/me/games/g/saves/other?view=revision");
      requests.at(-1).finish(reply);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(requests.at(-1).url, "/v1/me/games/g/saves/other");
      assert.equal(JSON.parse(requests.at(-1).options.body).expectedRevision, reply.revision);
      if (reply.revision === 7) requests.at(-1).finish({ error: "SAVE_REVISION_CONFLICT" }, 409);
      else requests.at(-1).finish({ revision: 9 });
      await pending;
    }
    const cached = save();
    assert.equal(JSON.parse(requests.at(-1).options.body).expectedRevision, 9);
    requests.at(-1).finish({ revision: 10 });
    await cached;
    const stale = send("gamewars:save", { reqId: "stale", sessionId, slot: "late", data: 8 });
    const beforeSwitch = requests.length;
    requests.at(-1).finish({ slot: "late", revision: 3 });
    setSession("c".repeat(64));
    await stale;
    assert.equal(requests.length, beforeSwitch, "切换账号后不使用旧版本发起写入");
    const count = requests.length;
    active.allowCloudSave = false;
    start();
    await send();
    assert.equal(init().initialSaveSlot, null);
    setCredential("");
    active.allowCloudSave = true;
    start();
    await send();
    assert.equal(init().initialSaveSlot, null);
    assert.equal(requests.length, count, "访客和审核不发私有请求");
  } finally {
    bridge.resetSession();
    setCredential("");
    Object.assign(globalThis, { window, document, fetch });
  }
});

test("整段 Range 只从 R2 读一次，复用整块缓存并保留 206 语义", async (t) => {
  const f = await fixture();
  try {
    const worker = await hostWorker();
    const { pubId, bytes } = await seedPublishedWithHtml(f, {
      slug: "whole-range",
      html: "asset".repeat(4096),
    });
    const url = `https://gamewars.test/v1/games/play/${pubId}/index.html`;
    const requests = [];
    const env = {
      ...f.env,
      OBJECTS: {
        get(key, options) {
          requests.push(options?.range?.length ?? bytes.length);
          return f.bucket.get(key, options);
        },
      },
    };
    const { ctx, drain } = makeExecCtx();
    for (const supportRange of [true, false]) {
      const edge = makeMemoryEdgeCache({ supportRange });
      requests.length = 0;
      await withMockCaches(edge.cache, async () => {
        for (const range of ["bytes=0-", "bytes=0-99999", "bytes=-99999"]) {
          const res = await worker.fetch(new Request(url, { headers: { Range: range } }), env, ctx);
          assert.equal(res.status, 206);
          assert.equal(
            res.headers.get("Content-Range"),
            `bytes 0-${bytes.length - 1}/${bytes.length}`,
          );
          assert.equal(res.headers.get("Content-Length"), String(bytes.length));
          assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
          assert.equal(await drain(), 0);
          if (range === "bytes=0-")
            t.diagnostic(
              `冷整段 Range: R2 GET ${requests.length}, 字节 ${requests.reduce((a, b) => a + b, 0)}`,
            );
          assert.equal(requests.length, 1);
        }
        const full = await worker.fetch(
          new Request(url, { headers: { Range: "bytes=0-", "If-Range": '"stale"' } }),
          env,
          ctx,
        );
        assert.equal(full.status, 200);
        assert.equal(full.headers.get("Content-Range"), null);
        assert.deepEqual(new Uint8Array(await full.arrayBuffer()), bytes);
        assert.equal(edge.stats().puts, 1);
        assert.equal(requests.length, 1);
        const part = await worker.fetch(
          new Request(url, { headers: { Range: "bytes=1-7" } }),
          env,
          ctx,
        );
        assert.equal(part.status, 206);
        assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.slice(1, 8));
        assert.equal(await drain(), 0);
        assert.equal(part.headers.get("X-GameWars-Blob-Cache"), "HIT");
        assert.equal(requests.length, 1);
      });
    }
  } finally {
    await f.dispose();
  }
});
