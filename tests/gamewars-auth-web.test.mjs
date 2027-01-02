import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { secretRange } from "../scripts/ci-secret-range.mjs";
import {
  attachGameWarsHostBridge,
  GAMEWARS_BRIDGE_PROTOCOL,
} from "../src/web/game-bridge.client.js";
import { fixture } from "./fixture.mjs";
import { hostWorker } from "./worker-fixture.mjs";

test("内置 Web 静态资源 ETag/304、CSP 护栏、IPv6 /64 限流与 CI 秘密扫描区间", async () => {
  const f = await fixture({
    textEnv: { RATE_LIMIT_PUBLIC_PER_MIN: "3" },
  });
  try {
    const home = await f.request("GET", "/", undefined, { token: null });
    assert.equal(home.status, 200);
    assert.match(String(home.body), /GameWars/);
    assert.match(String(home.body), /https:\/\/assetlibrary\.aiaimimi\.com/);
    assert.match(String(home.body), /id="creator-dialog"/);
    assert.match(
      home.headers.get("content-security-policy") ?? "",
      /form-action 'self' https:\/\/auth\.aiaimimi\.com/,
    );

    const etag = home.headers.get("etag");
    assert.ok(etag);
    const cached = await f.request("GET", "/", undefined, {
      token: null,
      headers: { "if-none-match": etag },
    });
    assert.equal(cached.status, 304);

    const ws = await f.request("GET", "/workspace", undefined, { token: null });
    assert.equal(ws.status, 200);
    assert.match(String(ws.body), /GameWars 工作台/);

    const bridgeJs = await f.request("GET", "/game-bridge.client.js", undefined, { token: null });
    assert.equal(bridgeJs.status, 200);
    assert.match(String(bridgeJs.body), /gamewars-bridge-v1/);
    const fingerprintedJs = await f.request(
      "GET",
      "/game-bridge.client.js?v=abcdef012345",
      undefined,
      { token: null },
    );
    assert.equal(fingerprintedJs.status, 200);
    assert.equal(
      fingerprintedJs.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );

    // 不同版本查询共用实际字节和强标签，但每次独立生成缓存策略和请求 ID。
    const tag = `"${createHash("sha256").update(bridgeJs.body).digest("hex").slice(0, 32)}"`;
    assert.equal(bridgeJs.headers.get("etag"), tag);
    assert.equal(fingerprintedJs.headers.get("etag"), tag);
    assert.equal(fingerprintedJs.body, bridgeJs.body);
    const [headJs, unchangedJs, plainJs] = await Promise.all([
      f.request("HEAD", "/game-bridge.client.js?v=2", undefined, { token: null }),
      f.request("GET", "/game-bridge.client.js?v=3", undefined, {
        token: null,
        headers: { "if-none-match": tag },
      }),
      f.request("GET", "/game-bridge.client.js", undefined, { token: null }),
    ]);
    assert.equal(headJs.status, 200);
    assert.equal(headJs.headers.get("etag"), tag);
    assert.equal(unchangedJs.status, 304);
    assert.equal(unchangedJs.body, "");
    assert.equal(plainJs.body, bridgeJs.body);
    assert.match(plainJs.headers.get("cache-control"), /max-age=300,/);
    assert.notEqual(plainJs.headers.get("x-request-id"), bridgeJs.headers.get("x-request-id"));

    // 同一 IPv6 /64 子网下轮换后缀仍共享限流配额
    for (const suffix of ["1", "2", "3"]) {
      const ok = await f.request("GET", "/v1/games/feed?limit=1", undefined, {
        token: null,
        headers: { "cf-connecting-ip": `2001:db8:abcd:0012::${suffix}` },
      });
      assert.equal(ok.status, 200);
    }
    const blocked = await f.request("GET", "/v1/games/feed?limit=1", undefined, {
      token: null,
      headers: { "cf-connecting-ip": "2001:db8:abcd:0012::9999" },
    });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get("retry-after"));

    const head = "a".repeat(40);
    const base = "b".repeat(40);
    assert.equal(
      secretRange("workflow_dispatch", "", head, () => true),
      `${head}^!`,
    );
    assert.equal(
      secretRange("push", base, head, () => true),
      `${base}..${head}`,
    );
    assert.equal(
      secretRange("push", "0".repeat(40), head, () => true),
      head,
    );
    assert.throws(
      () => secretRange("pull_request", "0".repeat(40), head, () => true),
      /CI_BASE_REQUIRED/,
    );
    assert.throws(() => secretRange("push", "", head, () => true), /CI_BASE_REQUIRED/);
  } finally {
    await f.dispose();
  }
});

test("Web 宿主 gamewars-bridge-v1 MessageChannel 专属端口握手、sessionId 绑定与存档增删查闭环", async () => {
  const listeners = new Map();
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = {
    location: { origin: "https://gamewars.aiaimimi.com" },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
  };

  try {
    const fakeIframe = { contentWindow: {} };
    let readyFired = false;
    const bridge = attachGameWarsHostBridge({
      getSession: () => ({
        iframe: fakeIframe,
        gameId: "game-1",
        mode: "slice",
        sliceId: "boss-1",
        title: "狂暴机械龙",
        loadoutTags: ["双刀"],
        presetPath: "",
        presetUrl: "",
        allowCloudSave: true,
      }),
      onReady: () => {
        readyFired = true;
      },
    });

    const channel = new MessageChannel();
    const received = [];
    const waitType = (expected) =>
      new Promise((resolve) => {
        const check = () => {
          const idx = received.findIndex((m) => m.type === expected);
          if (idx >= 0) resolve(received.splice(idx, 1)[0]);
        };
        channel.port1.onmessage = (evt) => {
          received.push(evt.data);
          check();
        };
        check();
      });
    channel.port1.start();

    const initWait = waitType("gamewars:init");
    await listeners.get("message")({
      source: fakeIframe.contentWindow,
      data: { protocol: GAMEWARS_BRIDGE_PROTOCOL, type: "gamewars:sdk-hello" },
      ports: [channel.port2],
    });
    const initMsg = await initWait;
    assert.match(initMsg.sessionId, /^web-/);
    assert.equal(initMsg.context.sessionId, initMsg.sessionId);
    assert.equal(initMsg.context.sliceId, "boss-1");

    channel.port1.postMessage({
      protocol: GAMEWARS_BRIDGE_PROTOCOL,
      sessionId: initMsg.sessionId,
      type: "gamewars:ready",
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readyFired, true);

    const saveWait = waitType("gamewars:save:ack");
    channel.port1.postMessage({
      protocol: GAMEWARS_BRIDGE_PROTOCOL,
      sessionId: initMsg.sessionId,
      type: "gamewars:save",
      reqId: "r1",
      slot: "slotA",
      data: { level: 9 },
    });
    const saveAck = await saveWait;
    assert.equal(saveAck.ok, true);
    assert.equal(saveAck.revision, 1);

    // 漏洞回归：省略 sessionId、二次重放 sdk-hello 劫持端口或绕过 MessagePort 走 window.postMessage 必须一律拦截
    const rogueChannel = new MessageChannel();
    let rogueReceived = false;
    rogueChannel.port1.onmessage = () => {
      rogueReceived = true;
    };
    rogueChannel.port1.start();
    await listeners.get("message")({
      source: fakeIframe.contentWindow,
      data: { protocol: GAMEWARS_BRIDGE_PROTOCOL, type: "gamewars:sdk-hello" },
      ports: [rogueChannel.port2],
    });
    channel.port1.postMessage({
      protocol: GAMEWARS_BRIDGE_PROTOCOL,
      type: "gamewars:save",
      reqId: "r-missing-sid",
      slot: "slotEvil",
      data: { hacked: true },
    });
    await listeners.get("message")({
      source: fakeIframe.contentWindow,
      data: {
        protocol: GAMEWARS_BRIDGE_PROTOCOL,
        sessionId: initMsg.sessionId,
        type: "gamewars:save",
        reqId: "r-window-bypass",
        slot: "slotWindowBypass",
        data: { hacked: true },
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(rogueReceived, false);
    rogueChannel.port1.close();

    const listWait = waitType("gamewars:list-saves:ack");
    channel.port1.postMessage({
      protocol: GAMEWARS_BRIDGE_PROTOCOL,
      sessionId: initMsg.sessionId,
      type: "gamewars:list-saves",
      reqId: "r2",
    });
    const listAck = await listWait;
    assert.equal(listAck.items.length, 1);
    assert.equal(listAck.items[0].slot, "slotA");

    const delWait = waitType("gamewars:delete-save:ack");
    channel.port1.postMessage({
      protocol: GAMEWARS_BRIDGE_PROTOCOL,
      sessionId: initMsg.sessionId,
      type: "gamewars:delete-save",
      reqId: "r3",
      slot: "slotA",
    });
    const delAck = await delWait;
    assert.equal(delAck.ok, true);
    assert.equal(delAck.deleted, true);

    bridge.resetSession();
    channel.port1.close();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test("NAccount 网页 PKCE 会话（CSRF 绑定）与 GameWarsClient 原生 Bearer 令牌鉴权", async () => {
  const f = await fixture();
  const worker = await hostWorker();
  const issuer = `https://${randomUUID()}.naccount.test`;
  const origin = "https://gamewars.aiaimimi.com";
  const env = {
    ...f.env,
    NACCOUNT_ISSUER: issuer,
    APP_ORIGIN: origin,
    NACCOUNT_CLIENT_ID: "gamewars-web-client",
    NACCOUNT_NATIVE_CLIENT_ID: "gamewars-native-client",
    NACCOUNT_SESSION_KEY: "a".repeat(64),
  };
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: "gw-key-1", alg: "RS256", use: "sig" };
  let active = true;
  let capturedVerifier = "";
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, options = {}) => {
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/oauth2/v1/authorize`,
        token_endpoint: `${issuer}/oauth2/v1/token`,
        userinfo_endpoint: `${issuer}/oauth2/v1/userinfo`,
        jwks_uri: `${issuer}/.well-known/jwks.json`,
        revocation_endpoint: `${issuer}/oauth2/v1/revoke`,
        end_session_endpoint: `${issuer}/oauth2/v1/logout`,
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        id_token_signing_alg_values_supported: ["RS256"],
      });
    if (url === `${issuer}/.well-known/jwks.json`) return Response.json({ keys: [jwk] });
    if (url === `${issuer}/oauth2/v1/token`) {
      const body = new URLSearchParams(options.body);
      capturedVerifier = body.get("code_verifier") ?? "";
      const now = Math.floor(Date.now() / 1000);
      const access = await new SignJWT({
        sub: "naccount-player-1",
        azp: "gamewars-web-client",
        tokenType: "user",
        scope: "openid profile",
        iss: issuer,
        iat: now,
        exp: now + 600,
      })
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
        .sign(privateKey);
      const id = await new SignJWT({
        sub: "naccount-player-1",
        aud: "gamewars-web-client",
        iss: issuer,
        iat: now,
        exp: now + 600,
      })
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
        .sign(privateKey);
      return Response.json({ access_token: access, token_type: "Bearer", id_token: id });
    }
    if (url === `${issuer}/oauth2/v1/userinfo`) {
      return active
        ? Response.json({ sub: "naccount-player-1" })
        : new Response(null, { status: 401 });
    }
    throw new Error(`UNEXPECTED_FETCH: ${url}`);
  };

  try {
    const startRes = await worker.fetch(
      new Request(`${origin}/auth/login?returnTo=workspace`, {
        method: "POST",
        headers: { Origin: origin },
      }),
      env,
    );
    assert.equal(startRes.status, 303);
    const authUrl = new URL(startRes.headers.get("location"));
    const flowCookie = startRes.headers.get("set-cookie").split(";")[0];

    const cbRes = await worker.fetch(
      new Request(
        `${origin}/auth/callback?state=${authUrl.searchParams.get("state")}&code=test-code`,
        { headers: { Cookie: flowCookie } },
      ),
      env,
    );
    assert.equal(cbRes.status, 303);
    assert.equal(cbRes.headers.get("location"), `${origin}/workspace`);
    assert.equal(
      createHash("sha256").update(capturedVerifier).digest("base64url"),
      authUrl.searchParams.get("code_challenge"),
    );
    const sessionCookie = cbRes.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-gamewars-session="))
      .split(";")[0];

    const sess = await (
      await worker.fetch(
        new Request(`${origin}/auth/session`, { headers: { Cookie: sessionCookie } }),
        env,
      )
    ).json();
    assert.equal(sess.principal, "naccount-player-1");

    const noCsrf = await worker.fetch(
      new Request(`${origin}/v1/me`, { headers: { Cookie: sessionCookie } }),
      env,
    );
    assert.equal(noCsrf.status, 403);

    const withCsrf = await worker.fetch(
      new Request(`${origin}/v1/me`, {
        headers: { Cookie: sessionCookie, "X-GameWars-CSRF": sess.csrf },
      }),
      env,
    );
    assert.equal(withCsrf.status, 200);

    // 验证同一已登录浏览器发起二次 login 产生挂起事务后，即使调用 POST /auth/logout 时未携带 flowCookie，
    // 也能通过 session.browser_hash 彻底清理同浏览器会话与挂起登录事务
    const secondLoginRes = await worker.fetch(
      new Request(`${origin}/auth/login`, {
        method: "POST",
        headers: { Origin: origin, Cookie: sessionCookie },
      }),
      env,
    );
    assert.equal(secondLoginRes.status, 303);
    const logoutRes = await worker.fetch(
      new Request(`${origin}/auth/logout`, {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: sessionCookie,
          "X-GameWars-CSRF": sess.csrf,
        },
      }),
      env,
    );
    assert.equal(logoutRes.status, 200);
    const logoutBody = await logoutRes.json();
    assert.match(logoutBody.logoutUrl ?? "", /\/oauth2\/v1\/logout\?/);
    const afterLogoutSess = await (
      await worker.fetch(
        new Request(`${origin}/auth/session`, { headers: { Cookie: sessionCookie } }),
        env,
      )
    ).json();
    assert.equal(afterLogoutSess.principal, null);
    const remainingLoginTx = await f.db
      .prepare("SELECT count(*) AS n FROM auth_transactions WHERE verifier NOT LIKE '%\"logout\"]'")
      .first();
    assert.equal(remainingLoginTx.n, 0);

    const now = Math.floor(Date.now() / 1000);
    const nativeToken = await new SignJWT({
      sub: "naccount-player-1",
      azp: "gamewars-native-client",
      tokenType: "user",
      scope: "openid profile",
      iss: issuer,
      iat: now,
      exp: now + 600,
    })
      .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
      .sign(privateKey);

    const nativeGame = await worker.fetch(
      new Request(`${origin}/v1/games`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${nativeToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `idem-${randomUUID()}`,
        },
        body: JSON.stringify({
          slug: "native-cli-game",
          title: "Native Upload Game",
          summary: "",
          orientation: "landscape",
          controls: ["touch"],
        }),
      }),
      env,
    );
    assert.equal(nativeGame.status, 201);

    active = false;
    const disabledRes = await worker.fetch(
      new Request(`${origin}/v1/me`, { headers: { Authorization: `Bearer ${nativeToken}` } }),
      env,
    );
    assert.equal(disabledRes.status, 401);
  } finally {
    globalThis.fetch = originalFetch;
    await f.dispose();
  }
});
