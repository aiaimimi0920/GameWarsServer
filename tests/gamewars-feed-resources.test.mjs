import assert from "node:assert/strict";
import test from "node:test";
import { createPrewarmScheduler, setCredential } from "../src/web/api.client.js";
import { createSocialCard } from "../src/web/feed-social.client.js";

function pendingRequests(t) {
  const calls = [];
  t.mock.method(globalThis, "fetch", (url, { signal, credentials }) => {
    const deferred = Promise.withResolvers();
    calls.push({ url, signal, credentials, ...deferred });
    return deferred.promise;
  });
  return calls;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("横滑保留公共文件，过期请求结束前不超并发，下一款入口最后预热", async (t) => {
  const calls = pendingRequests(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scheduler = createPrewarmScheduler(() => false);
  const base = "/v1/games/play/a";
  const item = { publicationId: "a", entryUrl: `${base}/index`, bootFiles: ["index", "sdk"] };
  const next = { entryUrl: "/v1/games/play/b/index" };
  const first = {
    presetUrl: `${base}/one`,
    clipUrl: `${base}/one.mp4`,
    preloadFiles: ["one", "sdk", "one.mp4"],
  };
  const second = {
    presetUrl: `${base}/two`,
    clipUrl: `${base}/two.mp4`,
    preloadFiles: ["two", "sdk", "two.mp4"],
  };
  scheduler.schedule(item, first, next);
  t.mock.timers.tick(210);
  assert.equal(calls.length, 0);
  scheduler.schedule(item, first, next);
  t.mock.timers.tick(10);
  assert.deepEqual(
    calls.map((c) => c.url),
    [item.entryUrl, first.presetUrl],
  );
  scheduler.schedule(item, second, next);
  t.mock.timers.tick(220);
  assert.equal(calls[0].signal.aborted, false);
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(calls.length, 2);
  calls[1].reject(new DOMException("Aborted", "AbortError"));
  await flush();
  assert.equal(calls[2].url, second.presetUrl);
  calls[0].resolve(new Response("html"));
  await flush();
  assert.equal(calls[3].url, `${base}/sdk`);
  calls[2].resolve(new Response("preset"));
  await flush();
  assert.equal(calls.length, 4);
  calls[3].resolve(new Response("sdk"));
  await flush();
  assert.equal(calls[4].url, next.entryUrl);
  scheduler.schedule(item, second, next);
  assert.equal(calls[4].signal.aborted, false);
  scheduler.schedule(next, {}, null);
  t.mock.timers.tick(220);
  assert.equal(calls[4].signal.aborted, false);
  assert.equal(calls.length, 5);
  assert.ok(calls.every((c) => c.credentials === "omit"));
  scheduler.stop();
  assert.equal(calls[4].signal.aborted, true);
  calls[4].resolve(new Response("late"));
  await flush();
});

test("进入后台或开玩取消排队和在途下载，失败的 URL 可以重新预热", async (t) => {
  const calls = pendingRequests(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let paused = false;
  const scheduler = createPrewarmScheduler(() => paused);
  const schedule = () => scheduler.schedule({ entryUrl: "/a" }, {}, { entryUrl: "/b" });
  schedule();
  t.mock.timers.tick(220);
  calls[0].resolve(new Response("bad", { status: 503 }));
  await flush();
  assert.equal(calls[1].url, "/b");
  paused = true;
  schedule();
  assert.equal(calls[1].signal.aborted, true);
  calls[1].reject(new Error("cancelled"));
  await flush();
  paused = false;
  schedule();
  scheduler.stop();
  t.mock.timers.tick(220);
  assert.equal(calls.length, 2);
  schedule();
  t.mock.timers.tick(220);
  assert.equal(calls[2].url, "/a");
  scheduler.stop();
  calls[2].resolve(new Response("late"));
  await flush();
  assert.equal(calls.length, 3);
});

test("社交卡只复用同一身份的读取，切卡取消旧请求且不接收迟到结果", async (t) => {
  const calls = pendingRequests(t);
  const previous = globalThis.document;
  globalThis.document = {
    getElementById: () => null,
    createElement: () => ({
      children: [],
      append(...nodes) {
        this.children.push(...nodes);
      },
      addEventListener() {},
      setAttribute() {},
    }),
  };
  try {
    const card = createSocialCard({});
    const id = "a".repeat(36);
    const old = card.syncPublication(id);
    await card.syncPublication(id);
    assert.equal(calls.length, 1);
    setCredential("test-only");
    const signed = card.syncPublication(id);
    assert.equal(calls[0].signal.aborted, true);
    assert.match(calls[1].url, /^\/v1\/me\//);
    const fresh = card.syncPublication("b".repeat(36));
    assert.equal(calls[1].signal.aborted, true);
    calls[2].resolve(Response.json({ creator: { id: "b", displayName: "新作者" } }));
    await fresh;
    calls[1].resolve(Response.json({ creator: { id: "a", displayName: "旧作者" } }));
    calls[0].reject(new Error("late"));
    await Promise.all([old, signed]);
    assert.equal(card.element.children[1].textContent, "新作者");
  } finally {
    setCredential("");
    globalThis.document = previous;
  }
});
