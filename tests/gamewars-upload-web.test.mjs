// 单进程离线验证：只替代宿主 DOM 和 fetch，工作台、API、摘要与事件处理均跑原模块。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setCredential, stopRequests } from "../src/web/api.client.js";

const workspace = "../src/web/workspace.client.js";
const game = {
  id: "00000000-0000-4000-8000-000000000001",
  slug: "ack-demo",
  title: "ACK",
  revision: 5,
};
const version = { id: "00000000-0000-4000-8000-000000000002", label: "v1.0.0", revision: 8 };
const versions = `/v1/games/${game.id}/versions`;
const base = `${versions}/${version.id}`;
const createUrl = `${versions}?view=upload`;
const submitUrl = `${base}/submit?view=upload`;
const csrf = "a".repeat(64);
const tick = () => new Promise((resolve) => setImmediate(resolve));

function file(path, text) {
  return Object.assign(new File([text], path.split("/").at(-1)), {
    webkitRelativePath: `demo/${path}`,
  });
}
const manifest = { slug: game.slug, entry: "index.html" };
const assets = [
  ["index.html", "<main>ACK</main>"],
  ["data/start.json", '{"stage":2}'],
];
const files = assets.map(([path, text]) => file(path, text));
const meta = assets.map(([path, text], i) => ({
  path,
  size: files[i].size,
  sha256: createHash("sha256").update(text).digest("hex"),
}));
const missing = meta.map(({ sha256, size }) => ({ sha256, size }));

function versionResponse(name, submitted) {
  const common = {
    ...version,
    state: submitted ? "pending_review" : "uploading",
    revision: version.revision + Number(submitted),
  };
  if (!submitted) {
    if (name === "plan-missing") return common;
    if (name === "plan-duplicate") return { ...common, missingBlobs: [missing[0], missing[0]] };
    if (name === "plan-size")
      return { ...common, missingBlobs: [missing[0], { ...missing[1], size: 0 }] };
    if (name === "plan-id") return { ...common, id: "../bad", missingBlobs: missing };
    if (name === "plan-revision") return { ...common, revision: 0, missingBlobs: missing };
  }
  if (submitted && name === "submit-wrong-id") return { ...common, id: game.id };
  if (name !== "legacy") {
    return submitted ? common : { ...common, missingBlobs: name === "cached" ? [] : missing };
  }
  // 旧 Worker 忽略查询，两个 POST 都返回完整版本对象，缺块比精简响应多两个字段。
  return {
    ...common,
    gameId: game.id,
    slug: game.slug,
    owner: "fixture",
    title: game.title,
    summary: "",
    orientation: "landscape",
    controls: ["touch"],
    entryPath: manifest.entry,
    totalBytes: meta.reduce((n, f) => n + f.size, 0),
    fileCount: meta.length,
    bootFiles: [manifest.entry],
    overviewClip: null,
    climaxSlices: [],
    bindingCurrent: true,
    reviewDecision: null,
    reviewReason: null,
    reviewer: null,
    verifiedSliceIds: [],
    publication: null,
    missingBlobs: submitted
      ? []
      : meta.map(({ sha256, size, path }) => ({
          sha256,
          size,
          samplePath: path,
          contentType: path.endsWith(".html") ? "text/html" : "application/json",
        })),
  };
}

function mount() {
  const ready = Promise.withResolvers();
  const elements = [];
  function createElement(tag, id = "") {
    const element = {
      tag,
      id,
      dataset: {},
      children: [],
      events: {},
      setAttribute(name, value) {
        this[name] = value;
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        this.children = nodes;
      },
      addEventListener(type, handler) {
        this.events[type] = handler;
        if (this.id === "ws-logout" && type === "click") ready.resolve();
      },
    };
    elements.push(element);
    return element;
  }
  const find = (id) => elements.find((e) => e.id === id) || null;
  globalThis.document = { createElement, getElementById: find };
  globalThis.window = {};
  createElement("section", "game-stage");
  createElement("button", "ws-logout");
  return { find, ready: ready.promise, banner: createElement("p", "ws-banner") };
}

const cases = [
  ["ack", 204, true],
  ["legacy", 200, true],
  ["mixed", 204, true],
  ["cached", 204, true],
  ["plan-missing", 204, false, /上传计划无效/],
  ["plan-duplicate", 204, false, /上传计划无效/],
  ["plan-size", 204, false, /上传计划无效/],
  ["plan-id", 204, false, /上传计划无效/],
  ["plan-revision", 204, false, /上传计划无效/],
  ["submit-wrong-id", 204, false, /提审回执无效/],
  ["create-error", 204, false, /409 CREATE_FAILED/],
  ["submit-error", 204, false, /409 SUBMIT_FAILED/],
  ["http-error", 409, false, /409 VERSION_NOT_UPLOADING/],
  ["unexpected-success", 202, false, /UNEXPECTED_BLOB_UPLOAD_STATUS: 202/],
  ["bad-json", 200, false, /JSON/],
  ["cancel", 204, false, /Aborted/],
  ["switch-account", 204, false, /Aborted/],
];

for (const [name, status, success, error] of cases) {
  await test(`工作台上传：${name}`, { timeout: 5000 }, async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
      Reflect.deleteProperty(globalThis, "document");
      Reflect.deleteProperty(globalThis, "window");
    });
    const { find, ready, banner } = mount();
    const creates = [],
      puts = [],
      submits = [],
      unknown = [],
      parsed = [];
    const expectedPuts =
      name.startsWith("plan-") || name === "cached" || name === "create-error" ? 0 : 2;
    const shouldSubmit = success || name.startsWith("submit-");
    let trace;
    let returned = 0;
    globalThis.fetch = async (url, options) => {
      const method = options.method || "GET";
      trace?.push(`${method} ${url}`);
      if (url === "/auth/session" && method === "GET") {
        return Response.json({ enabled: true, principal: "fixture", csrf });
      }
      if (method === "GET" && url === "/v1/me/games") return Response.json({ items: [game] });
      if (method === "GET" && ["/v1/game-reviews", versions].includes(url))
        return Response.json({ items: [] });
      if (method === "POST" && url === createUrl) {
        creates.push(options);
        if (name === "create-error")
          return Response.json({ error: "CREATE_FAILED" }, { status: 409 });
        return Response.json(versionResponse(name, false), { status: 201 });
      }
      if (method === "PUT") {
        const index = puts.push({ url, options }) - 1;
        // 让两路 PUT 同时在途；即使取消后底层仍回 204，API 也必须拒绝迟到的结果。
        await tick();
        if (!index && name === "switch-account") setCredential("fixture-next");
        if (!index && name === "cancel") stopRequests();
        const code = index ? (name === "legacy" || name === "mixed" ? 200 : 204) : status;
        const response =
          code === 204
            ? new Response(null, { status: 204 })
            : code === 409
              ? Response.json({ error: "VERSION_NOT_UPLOADING" }, { status: code })
              : name === "bad-json"
                ? new Response("{")
                : Response.json(
                    {
                      sha256: meta[index]?.sha256,
                      deduplicated: false,
                      missingBlobCount: 1 - index,
                    },
                    { status: code },
                  );
        const read = response.json.bind(response);
        response.json = () => {
          parsed.push(code);
          return read();
        };
        returned++;
        return response;
      }
      if (method === "POST" && url === submitUrl) {
        submits.push({ options, returned });
        if (name === "submit-error")
          return Response.json({ error: "SUBMIT_FAILED" }, { status: 409 });
        return Response.json(versionResponse(name, true), { status: 200 });
      }
      unknown.push(`${method} ${url}`);
      throw new Error("UNEXPECTED_REQUEST");
    };
    await import(`${workspace}?case=${name}`);
    await ready;
    const form = find("game-bundle-form");
    const button = form.children.find((e) => e.type === "submit");
    find("game-dir-files").files = [file("gamewars.game.json", JSON.stringify(manifest)), ...files];
    trace = [];
    const upload = form.events.submit({ preventDefault() {} });
    assert.equal(button.disabled, true);
    await upload;
    await tick();
    assert.equal(button.disabled, false);
    assert.deepEqual(unknown, []);
    assert.deepEqual(trace, [
      `POST ${createUrl}`,
      ...missing.slice(0, expectedPuts).map((m) => `PUT ${base}/blobs/${m.sha256}?view=ack`),
      ...(shouldSubmit ? [`POST ${submitUrl}`] : []),
      ...(success ? [`GET ${versions}`] : []),
    ]);
    assert.equal(creates.length, 1);
    for (const req of [...creates, ...submits.map((s) => s.options)]) {
      assert.equal(req.headers["Content-Type"], "application/json");
      assert.equal(req.headers["X-GameWars-CSRF"], csrf);
      assert.ok(req.headers["Idempotency-Key"]);
    }
    assert.deepEqual(JSON.parse(creates[0].body), {
      label: version.label,
      gameRevision: game.revision,
      manifest,
      files: meta,
    });
    assert.equal(puts.length, expectedPuts);
    for (const [i, { url, options }] of puts.entries()) {
      assert.equal(url, `${base}/blobs/${meta[i].sha256}?view=ack`);
      assert.equal(options.body, files[i]);
      assert.equal(options.headers["Content-Type"], "application/octet-stream");
      assert.equal(options.headers["X-GameWars-CSRF"], csrf);
      assert.equal(options.credentials, "same-origin");
      assert.equal(options.cache, "no-store");
    }
    assert.equal(submits.length, Number(shouldSubmit));
    assert.equal(banner.dataset.tone, success ? "success" : "error", banner.textContent);
    assert.match(banner.textContent, error || /去重上传并提审完成/);
    if (shouldSubmit) {
      assert.equal(submits[0].returned, expectedPuts);
      assert.notEqual(
        creates[0].headers["Idempotency-Key"],
        submits[0].options.headers["Idempotency-Key"],
      );
      assert.deepEqual(JSON.parse(submits[0].options.body), { revision: version.revision });
      assert.deepEqual(parsed, name === "legacy" ? [200, 200] : name === "mixed" ? [200] : []);
    } else if (expectedPuts) {
      assert.equal(puts[1].options.signal.aborted, true);
    }
  });
}
