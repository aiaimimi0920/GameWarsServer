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
      !/^\/v1\/games\/(?:feed(?:\?|\/[0-9a-f-]{36}(?:\/social)?$|$)|creators\/[0-9a-f]{32}(?:\?|$))/.test(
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
