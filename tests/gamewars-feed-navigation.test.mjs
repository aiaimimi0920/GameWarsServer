import assert from "node:assert/strict";
import test from "node:test";
import { setCredential } from "../src/web/api.client.js";

function card(letter) {
  return {
    publicationId: letter.repeat(36),
    title: letter,
    entryUrl: `/${letter}/index.html`,
    climaxSlices: [1, 2].map((n) => ({
      id: `${letter}-${n}`,
      title: `场景 ${n}`,
      clipUrl: `/${letter}/${n}.mp4`,
      presetUrl: `/${letter}/${n}.json`,
    })),
  };
}

test("内置 Web 同帧连滑只加载落点，立即秒玩不启动短片，退出和前台恢复正确片段", async (t) => {
  const nodes = [],
    frames = new Map(),
    social = [],
    loads = [],
    plays = [],
    presets = [];
  let seq = 0;
  class Element extends EventTarget {
    children = [];
    dataset = {};
    attrs = new Map();
    constructor(tag) {
      super();
      this.tag = tag;
      nodes.push(this);
    }
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    setAttribute(key, value) {
      this.attrs.set(key, value);
      if (this.tag === "video" && key === "src") loads.push(value);
    }
    getAttribute(key) {
      return this.attrs.get(key) ?? null;
    }
    removeAttribute(key) {
      this.attrs.delete(key);
    }
    click() {
      this.dispatchEvent(new Event("click"));
    }
    pause() {
      this.paused = true;
    }
    load() {}
    async play() {
      this.paused = false;
      plays.push(this.getAttribute("src"));
    }
  }
  const byId = (id) => nodes.find((n) => n.id === id);
  const press = (text) => nodes.find((n) => n.textContent === text).click();
  const doc = Object.assign(new EventTarget(), {
    createElement: (tag) => new Element(tag),
    getElementById: byId,
    hidden: false,
  });
  const frame = async () => {
    for (const [id, fn] of [...frames]) if (frames.delete(id)) fn();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const globals = {
    document: doc,
    window: Object.assign(new EventTarget(), { location: new URL("http://localhost/") }),
    HTMLVideoElement: Element,
    requestAnimationFrame: (fn) => {
      frames.set(++seq, fn);
      return seq;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else delete globalThis[name];
    });
    Object.assign(globalThis, { [name]: value });
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.startsWith("/v1/games/feed?")) return Response.json({ items: [card("a"), card("b")] });
    if (url.endsWith("/social")) social.push(url);
    if (url.endsWith(".json")) presets.push(url);
    return Response.json({ creator: { id: "one" } });
  });
  await import("../src/web/feed.client.js");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(loads, ["/a/1.mp4"]);
  const burst = () => {
    for (let i = 0; i < 13; i++) press(i % 2 ? "↑ 上一款" : "↓ 下一款");
    press("下一段 →");
  };
  const video = byId("store-game-video");
  burst();
  assert.equal(byId("store-game-title").textContent, "b");
  assert.equal(nodes.find((n) => n.textContent?.startsWith("♥ 喜欢")).disabled, true);
  byId("store-game-play-slice").click();
  await frame();
  t.diagnostic(`loads=${loads.length - 1} plays=${plays.length - 1} social=${social.length - 1}`);
  assert.deepEqual(presets, ["/b/2.json"]);
  assert.equal(
    nodes.find((n) => n.tag === "iframe").getAttribute("src"),
    "/b/index.html?mode=slice&slice=b-2",
  );
  assert.deepEqual([loads.length, plays.length, social.length], [1, 1, 2]);
  assert.equal(social.at(-1), `/v1/games/feed/${"b".repeat(36)}/social`);
  assert.equal(video.getAttribute("src"), null);
  byId("store-game-exit").click();
  assert.equal(video.getAttribute("src"), "/b/2.mp4");
  press("↑ 上一款");
  burst();
  press("← 上一段");
  await frame();
  assert.deepEqual(loads, ["/a/1.mp4", "/b/2.mp4", "/b/1.mp4"]);
  assert.equal(social.length, 3);
  press("下一段 →");
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  await frame();
  assert.equal(video.getAttribute("src"), null);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(video.getAttribute("src"), "/b/2.mp4");
  assert.equal(plays.length, 4);
  assert.equal(frames.size, 0);
  // 已排队的访客读取不能改用后来登录的身份发出。
  press("↑ 上一款");
  setCredential("test-only");
  try {
    await frame();
    assert.equal(social.length, 3);
    press("下一段 →");
    await frame();
    assert.equal(social.at(-1), `/v1/me/games/${"a".repeat(36)}/social`);
  } finally {
    setCredential("");
  }
});
