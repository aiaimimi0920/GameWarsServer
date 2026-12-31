import type { ReviewConfig } from "./games/policy";
import { authenticatedGameRoutes, publicGameRoutes } from "./games/routes";
import { privateGameSocialRoutes, publicGameSocialRoutes } from "./games/social-routes";
import { HttpError, json } from "./http";
import { authenticate, type IdentityConfig } from "./identity";
import type { NAccountEnv } from "./identity/naccount-config";
import { authRoutes } from "./identity/naccount-routes";
import { naccountIdentity } from "./identity/naccount-session";
import { observeResponse } from "./operations/events";
import { gameReadiness, readiness, type StorageEnv } from "./operations/readiness";
import { scheduledWork } from "./operations/scheduled";
import type { TrafficCacheEnv } from "./traffic/cache";
import { enforceTrafficGuard, RateLimitError, type TrafficLimitEnv } from "./traffic/rate-limit";
import { webRoutes } from "./web/routes";

interface Env
  extends IdentityConfig,
    StorageEnv,
    ReviewConfig,
    NAccountEnv,
    TrafficCacheEnv,
    TrafficLimitEnv {
  RELEASE_SHA?: string;
  RELEASE_VERSION?: string;
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const id = crypto.randomUUID();
    const start = performance.now();
    let response: Response;
    let pathname: string | undefined;
    try {
      const url = await enforceTrafficGuard(request, env);
      pathname = url.pathname;
      response = await route(request, url, env, ctx);
    } catch (error) {
      if (error instanceof RateLimitError) {
        response = json({ error: error.code }, error.status);
        response.headers.set("Retry-After", String(error.retryAfter));
      } else {
        response =
          error instanceof HttpError
            ? json({ error: error.code }, error.status)
            : json({ error: "SERVICE_UNAVAILABLE" }, 503);
      }
    }
    return observeResponse(request, response, id, start, pathname);
  },
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    await scheduledWork(env);
  },
} satisfies ExportedHandler<Env>;

async function route(
  request: Request,
  url: URL,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const path = url.pathname;
  if (!path.startsWith("/v1/")) {
    const auth = await authRoutes(request, url, env);
    if (auth) return auth;
    const web = await webRoutes(request, url);
    if (web) return web;
  }
  if (request.method === "GET" && path === "/healthz") {
    return json({
      service: "gamewars",
      status: "alive",
      ...(env.RELEASE_SHA ? { sourceSha: env.RELEASE_SHA, version: env.RELEASE_VERSION } : {}),
    });
  }
  if (request.method === "GET" && path === "/readyz") return readiness(env);
  if (request.method === "GET" && path === "/readyz/games") return gameReadiness(env);

  const publicGames = await publicGameRoutes(request, url, env, ctx);
  if (publicGames) return publicGames;
  const publicSocial = await publicGameSocialRoutes(request, url, env.DB, env, ctx);
  if (publicSocial) return publicSocial;

  const principal = env.NACCOUNT_ISSUER
    ? await naccountIdentity(request, env)
    : await authenticate(request, env);
  if (request.method === "GET" && path === "/v1/me") return json({ principal });

  const privateSocial = await privateGameSocialRoutes(request, url, env.DB, principal, ctx);
  if (privateSocial) return privateSocial;
  const gameResponse = await authenticatedGameRoutes(request, url, env, principal, ctx);
  if (gameResponse) return gameResponse;

  throw new HttpError(404, "NOT_FOUND");
}
