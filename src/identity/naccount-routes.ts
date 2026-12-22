import { HttpError, json } from "../http";
import {
  cookie,
  cookieHeader,
  flowCookie,
  logoutCookie,
  type NAccountEnv,
  naccountConfig,
  sameOrigin,
  sessionCookie,
} from "./naccount-config";
import { naccountEndpoints } from "./naccount-discovery";
import { providerJson } from "./naccount-http";
import { validateNAccountLogin } from "./naccount-provider";
import { csrfCheck, naccountIdentity, sessionRecord } from "./naccount-session";
import {
  authContext,
  expireAuth,
  hash,
  pkce,
  randomSecret,
  seal,
  sessionHash,
  unseal,
} from "./session-store";

function redirect(location: string, cookies: string[]) {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 303, headers });
}

async function login(request: Request, env: NAccountEnv) {
  sameOrigin(request, env);
  const config = naccountConfig(env);
  const params = new URL(request.url).searchParams;
  const destination = params.get("returnTo");
  if (
    [...params.keys()].some((key) => key !== "returnTo") ||
    params.getAll("returnTo").length > 1 ||
    (destination !== null && destination !== "workspace")
  )
    throw new HttpError(400, "AUTH_RETURN_REJECTED");
  const { authorization_endpoint } = await naccountEndpoints(config.issuer);
  await expireAuth(env.DB);
  const currentSession = cookie(request, sessionCookie);
  const browser = currentSession
    ? await hash(`login-browser:${currentSession}`)
    : cookie(request, flowCookie) || randomSecret();
  const state = randomSecret();
  const verifier = randomSecret();
  const old = cookie(request, flowCookie);
  const [stateHash, browserHash, oldHash, challenge] = await Promise.all([
    hash(state),
    hash(browser),
    old && old !== browser ? hash(old) : null,
    pkce(verifier),
  ]);
  const sealed = await seal(
    env,
    JSON.stringify({ verifier, destination }),
    authContext(env, `login:${stateHash}`),
  );
  // 同一浏览器的新事务在一次批处理内替换旧事务，仍由 SQL 强制容量上限。
  const [, inserted] = await env.DB.batch([
    env.DB.prepare("DELETE FROM auth_transactions WHERE browser_hash IN (?, ?)").bind(
      browserHash,
      oldHash,
    ),
    env.DB.prepare(`INSERT INTO auth_transactions(state_hash,browser_hash,verifier,expires_at)
      SELECT ?,?,?,? WHERE (SELECT count(*) FROM auth_transactions) < 1000`).bind(
      stateHash,
      browserHash,
      sealed,
      Date.now() + 300000,
    ),
  ]);
  if (inserted?.meta.changes !== 1) throw new HttpError(429, "LOGIN_CAPACITY_EXCEEDED");
  const url = new URL(authorization_endpoint);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: "openid profile",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return redirect(url.href, [cookieHeader(flowCookie, browser, 300)]);
}

async function callback(request: Request, env: NAccountEnv) {
  const config = naccountConfig(env);
  const params = new URL(request.url).searchParams;
  const state = params.get("state") ?? "";
  const browser = cookie(request, flowCookie);
  if (!/^[0-9a-f]{64}$/.test(state) || !browser || params.getAll("state").length !== 1)
    throw new HttpError(400, "AUTH_CALLBACK_REJECTED");
  const [stateHash, browserHash] = await Promise.all([hash(state), hash(browser)]);
  const flow = await env.DB.prepare(
    "UPDATE auth_transactions SET consumed = 1 WHERE state_hash = ? AND browser_hash = ? AND expires_at > ? AND consumed = 0 RETURNING verifier",
  )
    .bind(stateHash, browserHash, Date.now())
    .first<{ verifier: string }>();
  if (!flow) throw new HttpError(400, "AUTH_CALLBACK_REJECTED");
  const clearFlow = cookieHeader(flowCookie, "", 0);
  try {
    const loginFlow = JSON.parse(
      await unseal(env, flow.verifier, authContext(env, `login:${stateHash}`)),
    );
    if (loginFlow.destination !== null && loginFlow.destination !== "workspace")
      throw new HttpError(400, "AUTH_RETURN_REJECTED");
    const code = params.get("code");
    if (params.has("error") || !code || code.length > 4096 || params.getAll("code").length !== 1)
      throw new HttpError(400, "AUTH_CALLBACK_REJECTED");
    const { token_endpoint } = await naccountEndpoints(config.issuer);
    const result = await providerJson(token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: loginFlow.verifier,
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
      }).toString(),
    });
    if (
      result.token_type !== "Bearer" ||
      typeof result.access_token !== "string" ||
      typeof result.id_token !== "string"
    )
      throw new HttpError(401, "UNAUTHENTICATED");
    const identity = await validateNAccountLogin(env, result.id_token, result.access_token);
    const session = randomSecret();
    const previous = cookie(request, sessionCookie);
    const [hashedSession, csrf, prevHash] = await Promise.all([
      sessionHash(env, session),
      hash(`csrf:${session}`),
      previous ? sessionHash(env, previous) : null,
    ]);
    const [sealedToken, csrfHash] = await Promise.all([
      seal(env, result.access_token, authContext(env, `session:${hashedSession}`)),
      hash(csrf),
    ]);
    const batchOps: D1PreparedStatement[] = [
      env.DB.prepare(
        "INSERT INTO auth_sessions(session_hash,principal,access_token,csrf_hash,browser_hash,expires_at) SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM auth_transactions WHERE state_hash = ? AND consumed = 1 AND expires_at > ?)",
      ).bind(
        hashedSession,
        identity.principal,
        sealedToken,
        csrfHash,
        browserHash,
        identity.expiresAt,
        stateHash,
        Date.now(),
      ),
      env.DB.prepare("DELETE FROM auth_transactions WHERE browser_hash = ?").bind(browserHash),
    ];
    if (prevHash) {
      batchOps.push(
        env.DB.prepare(
          "DELETE FROM auth_sessions WHERE session_hash = ? AND EXISTS(SELECT 1 FROM auth_sessions WHERE session_hash = ?)",
        ).bind(prevHash, hashedSession),
      );
    }
    const created = await env.DB.batch(batchOps);
    if (created[0]?.meta.changes !== 1) throw new HttpError(400, "AUTH_CALLBACK_CANCELLED");
    return redirect(
      loginFlow.destination === "workspace" ? `${config.origin}/workspace` : config.origin,
      [
        clearFlow,
        cookieHeader(
          sessionCookie,
          session,
          Math.max(1, Math.floor((identity.expiresAt - Date.now()) / 1000)),
        ),
      ],
    );
  } catch {
    await env.DB.prepare("DELETE FROM auth_transactions WHERE state_hash = ?")
      .bind(stateHash)
      .run();
    return redirect(`${config.origin}/?auth=failed`, [clearFlow]);
  }
}

async function logout(request: Request, env: NAccountEnv) {
  const config = naccountConfig(env);
  const session = await sessionRecord(request, env);
  await csrfCheck(request, env, session);
  const currentSession = cookie(request, sessionCookie);
  const rawFlow = cookie(request, flowCookie);
  const logoutBrowser = randomSecret();
  const state = randomSecret();
  const [sessionDerivedHash, flowHash, logoutStateHash, logoutBrowserHash] = await Promise.all([
    currentSession
      ? hash(`login-browser:${currentSession}`).then((h) => hash(h))
      : Promise.resolve(session.browser_hash),
    rawFlow ? hash(rawFlow) : Promise.resolve<string | null>(null),
    hash(state),
    hash(logoutBrowser),
  ]);
  const effectiveFlowHash = flowHash ?? sessionDerivedHash;
  const [, , pending] = await env.DB.batch([
    env.DB.prepare("DELETE FROM auth_transactions WHERE browser_hash IN (?, ?, ?)").bind(
      session.browser_hash,
      sessionDerivedHash,
      effectiveFlowHash,
    ),
    env.DB.prepare(
      "DELETE FROM auth_sessions WHERE session_hash = ? OR browser_hash IN (?, ?, ?)",
    ).bind(session.session_hash, session.browser_hash, sessionDerivedHash, effectiveFlowHash),
    env.DB.prepare(`INSERT INTO auth_transactions(state_hash,browser_hash,verifier,expires_at)
    SELECT ?,?,?,? WHERE (SELECT count(*) FROM auth_transactions) < 1000`).bind(
      logoutStateHash,
      logoutBrowserHash,
      authContext(env, "logout"),
      Date.now() + 300000,
    ),
  ]);
  let logoutUrl: string | null = null;
  if (pending?.meta.changes === 1) {
    try {
      const { end_session_endpoint } = await naccountEndpoints(config.issuer);
      const url = new URL(end_session_endpoint);
      url.search = new URLSearchParams({
        client_id: config.clientId,
        post_logout_redirect_uri: config.redirectUri,
        state,
      }).toString();
      logoutUrl = url.href;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }
  const response = json({ logoutUrl });
  response.headers.append("Set-Cookie", cookieHeader(sessionCookie, "", 0));
  response.headers.append("Set-Cookie", cookieHeader(flowCookie, "", 0));
  response.headers.append(
    "Set-Cookie",
    cookieHeader(logoutCookie, logoutUrl ? logoutBrowser : "", logoutUrl ? 300 : 0),
  );
  return response;
}

async function logoutCallback(request: Request, env: NAccountEnv, state: string) {
  const browser = cookie(request, logoutCookie);
  if (!browser || !/^[0-9a-f]{64}$/.test(state)) throw new HttpError(400, "AUTH_CALLBACK_REJECTED");
  const result = await env.DB.prepare(
    "DELETE FROM auth_transactions WHERE state_hash = ? AND browser_hash = ? AND verifier = ? AND expires_at > ?",
  )
    .bind(await hash(state), await hash(browser), authContext(env, "logout"), Date.now())
    .run();
  if (result.meta.changes !== 1) throw new HttpError(400, "AUTH_CALLBACK_REJECTED");
  return redirect(naccountConfig(env).origin, [cookieHeader(logoutCookie, "", 0)]);
}

export async function authRoutes(request: Request, env: NAccountEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/auth/")) return null;
  if (!env.NACCOUNT_ISSUER) {
    if (url.pathname === "/auth/session" && request.method === "GET")
      return json({ enabled: false });
    throw new HttpError(503, "IDENTITY_NOT_CONFIGURED");
  }
  const config = naccountConfig(env);
  if (url.origin !== config.origin) throw new HttpError(400, "AUTH_ORIGIN_REJECTED");
  if (url.pathname === "/auth/login" && request.method === "POST") return login(request, env);
  if (url.pathname === "/auth/callback" && request.method === "GET") {
    const params = url.searchParams;
    const state = params.get("state");
    return state && params.size === 1
      ? logoutCallback(request, env, state)
      : callback(request, env);
  }
  if (url.pathname === "/auth/session" && request.method === "GET") {
    try {
      const principal = await naccountIdentity(request, env, false);
      return json({
        enabled: true,
        principal,
        csrf: await hash(`csrf:${cookie(request, sessionCookie)}`),
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 401)
        return json({ enabled: true, principal: null });
      throw error;
    }
  }
  if (url.pathname === "/auth/logout" && request.method === "POST") return logout(request, env);
  throw new HttpError(404, "NOT_FOUND");
}
