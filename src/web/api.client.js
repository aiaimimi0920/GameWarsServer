let credential = "";
let sessionCsrf = "";
let generation = 0;
const controllers = new Set();
const publicControllers = new Set();
const keys = new Map();
let logoutJob = null;

export function setCredential(value) {
  resetCredentials(false);
  credential = value.trim();
}

function resetCredentials(keepPublic) {
  if (!keepPublic) stopRequests();
  else for (const controller of controllers) controller.abort();
  generation += 1;
  credential = "";
  sessionCsrf = "";
  keys.clear();
}

export function connected() {
  return credential.length > 0 || sessionCsrf.length > 0;
}

// 供跨多个异步步骤的启动流程校验身份，不暴露凭据。
export function identityGeneration() {
  return generation;
}

export function setSession(csrf) {
  // 首屏并行恢复登录时，匿名公开流不携带身份，不能因 /auth/session 先完成而被取消。
  resetCredentials(!connected());
  if (!/^[0-9a-f]{64}$/.test(csrf)) throw new Error("INVALID_SESSION");
  sessionCsrf = csrf;
}

export function stopRequests() {
  for (const controller of controllers) controller.abort();
  for (const controller of publicControllers) controller.abort();
}

async function authJson(path, options = {}) {
  const current = generation;
  const controller = new AbortController();
  controllers.add(controller);
  const timer = setTimeout(() => controller.abort(), 10000);
  let response;
  try {
    response = await fetch(path, {
      ...options,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("SESSION_REQUEST_FAILED");
    const result = await response.json();
    if (controller.signal.aborted || current !== generation)
      throw new DOMException("Aborted", "AbortError");
    return result;
  } finally {
    if (response?.body && !response.bodyUsed && !response.body.locked)
      await response.body.cancel().catch(() => {});
    clearTimeout(timer);
    controllers.delete(controller);
  }
}

export function readSession() {
  return authJson("/auth/session");
}

export function logoutSession() {
  if (logoutJob) return logoutJob;
  logoutJob = (async () => {
    const result = await authJson("/auth/logout", {
      method: "POST",
      headers: { "X-GameWars-CSRF": sessionCsrf },
    });
    setCredential("");
    if (result.logoutUrl === null) return "/";
    const url = new URL(result.logoutUrl);
    if (url.origin !== "https://auth.aiaimimi.com" || url.pathname !== "/oauth2/v1/logout")
      throw new Error("INVALID_LOGOUT_URL");
    return url.href;
  })().finally(() => {
    logoutJob = null;
  });
  return logoutJob;
}

export function operationKey(scope, body) {
  const fingerprint = JSON.stringify([scope, body]);
  if (!keys.has(fingerprint)) {
    if (keys.size >= 32) keys.clear();
    keys.set(fingerprint, { key: crypto.randomUUID() });
  }
  return { fingerprint, key: keys.get(fingerprint).key };
}

export async function withResponse(
  path,
  { method = "GET", body, signal, key, raw = false, publicRead = false, reload = false } = {},
  consume,
) {
  if (!connected() && !publicRead) throw new Error("IDENTITY_REQUIRED");
  const needsFullUrlParse = path.includes("..") || path.includes("\\") || path.includes("//");
  if (
    !path.startsWith("/v1/") ||
    (needsFullUrlParse && !new URL(path, "http://gamewars.invalid").pathname.startsWith("/v1/"))
  ) {
    throw new Error("INVALID_API_PATH");
  }
  if (
    publicRead &&
    (method !== "GET" ||
      !/^\/v1\/games\/(?:feed(?:\?|\/[0-9a-f-]{36}(?:\/social|\?view=cards)?$|$)|creators\/[0-9a-f]{32}(?:\?|$))/.test(
        path,
      ))
  ) {
    throw new Error("INVALID_PUBLIC_API_PATH");
  }
  const current = generation;
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const pending = publicRead ? publicControllers : controllers;
  pending.add(controller);
  const timer = setTimeout(abort, raw ? 180000 : 30000);
  let response;
  try {
    response = await fetch(path, {
      method,
      signal: controller.signal,
      redirect: "error",
      credentials: sessionCsrf && !publicRead ? "same-origin" : "omit",
      cache: !publicRead ? "no-store" : reload ? "no-cache" : "default",
      headers: {
        ...(publicRead
          ? {}
          : sessionCsrf
            ? { "X-GameWars-CSRF": sessionCsrf }
            : { Authorization: `Bearer ${credential}` }),
        ...(body === undefined
          ? {}
          : { "Content-Type": raw ? "application/octet-stream" : "application/json" }),
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
    });
    if ((!publicRead && current !== generation) || controller.signal.aborted)
      throw new DOMException("Aborted", "AbortError");
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw Object.assign(new Error(`${response.status} ${result.error ?? "REQUEST_FAILED"}`), {
        status: response.status,
        code: result.error,
      });
    }
    const result = await consume(response);
    if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
    return result;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (response?.body && !response.bodyUsed && !response.body.locked)
      await response.body.cancel().catch(() => {});
    clearTimeout(timer);
    pending.delete(controller);
  }
}

export function api(path, options = {}) {
  return withResponse(path, options, (res) => res.json());
}

export function fetchFeedCard(publicationId, signal, reload = false) {
  return api(`/v1/games/feed/${encodeURIComponent(publicationId)}?view=cards`, {
    publicRead: true,
    signal,
    reload,
  });
}

// 卡片和选片状态同步更新，只有切换时的视频请求等到绘制前提交。首屏和恢复不等帧。
export function createFeedPreview(video, paused) {
  const prewarm = createPrewarmScheduler(
    () => paused() || typeof globalThis.HTMLVideoElement === "undefined",
  );
  let frame = null;
  let target = null;

  function play() {
    frame = null;
    const url = target;
    target = null;
    if (paused()) return;
    if (video.getAttribute("src") !== url) video.setAttribute("src", url);
    else if (video.paused === false) return;
    video.play?.().catch(() => {});
  }

  function show(item, clip, next, switching) {
    // 预热立即更新保留集合，避免旧卡的 220ms 计时器在下一帧前触发。
    prewarm.schedule(item, clip, next);
    target = clip.clipUrl;
    if (switching) {
      if (frame === null) frame = requestAnimationFrame(play);
    } else {
      if (frame !== null) cancelAnimationFrame(frame);
      play();
    }
  }

  function stop(release = false) {
    prewarm.stop();
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    const src = video.getAttribute("src");
    // 首帧到达前只允许保留同一短片的底图。
    const stale = target !== null && target !== src;
    target = null;
    if (!src) return;
    video.pause();
    if (release || stale) {
      video.removeAttribute("src");
      video.load();
    }
  }
  return { show, stop };
}

// 切短片时保留仍需的在途 URL。已取消的请求也要等到真正结束才归还并发名额。
export function createPrewarmScheduler(paused) {
  const warmed = new Set();
  const active = new Map();
  let queue = new Set();
  let timer = null;
  let nextEntry = null;

  function remember(url) {
    if (warmed.size >= 256) warmed.delete(warmed.values().next().value);
    warmed.add(url);
  }

  function stop() {
    clearTimeout(timer);
    timer = null;
    queue.clear();
    nextEntry = null;
    for (const ctrl of active.values()) ctrl.abort();
  }

  async function download(url) {
    const ctrl = new AbortController();
    active.set(url, ctrl);
    const { signal } = ctrl;
    try {
      const res = await fetch(url, { signal, credentials: "omit" });
      if (res.ok && res.body) {
        await res.body.pipeTo(new WritableStream(), { signal });
        if (!signal.aborted) remember(url);
      } else await res.body?.cancel();
    } catch {
      // 预热失败不计为命中；前台仍可按需读取。
    } finally {
      active.delete(url);
      pump();
    }
  }

  function pump() {
    if (timer !== null || paused()) return;
    for (const url of queue) {
      if (active.size >= 2) return;
      if (active.has(url)) continue;
      queue.delete(url);
      if (!warmed.has(url)) void download(url);
    }
    if (!active.size && nextEntry) {
      const url = nextEntry;
      nextEntry = null;
      if (!warmed.has(url)) void download(url);
    }
  }

  function schedule(item, clip, nextItem) {
    if (!item || !clip || paused()) return stop();
    const base = `/v1/games/play/${item.publicationId}`;
    const wanted = new Set([item.entryUrl, clip.presetUrl].filter(Boolean));
    for (const path of item.bootFiles || []) wanted.add(`${base}/${path}`);
    for (const path of clip.preloadFiles || []) wanted.add(`${base}/${path}`);
    // 当前短片由 video 按需读取，不能因启动清单重叠再并发下载整个视频。
    wanted.delete(clip.clipUrl);
    for (const url of wanted) if (warmed.has(url)) wanted.delete(url);
    let next = nextItem?.entryUrl || null;
    if (wanted.has(next) || warmed.has(next)) next = null;
    for (const [url, ctrl] of active) {
      if (ctrl.signal.aborted) continue;
      if (wanted.delete(url)) continue;
      if (url === next && !wanted.size) next = null;
      else ctrl.abort();
    }
    // 同一组资源反复重绘时不重置防抖时间，也不暂停已经开始的队列。
    if (
      next === nextEntry &&
      wanted.size === queue.size &&
      [...wanted].every((url) => queue.has(url))
    )
      return;
    nextEntry = next;
    queue = wanted;
    clearTimeout(timer);
    timer = null;
    if (!queue.size && !nextEntry) return;
    timer = setTimeout(() => {
      timer = null;
      pump();
    }, 220);
  }

  return { stop, schedule };
}
