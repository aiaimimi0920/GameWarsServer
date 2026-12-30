import { exactFields, HttpError, json, readJson, uuid } from "../http";
import {
  parseEdgeTtl,
  purgePublicPages,
  type TrafficCacheEnv,
  withPublicEdgeCache,
} from "../traffic/cache";
import { cardsRequested } from "./records";
import {
  creatorWorks,
  gameSocial,
  isCreatorId,
  isSocialKind,
  ownCreator,
  setGameSocial,
  socialLibrary,
  updateCreator,
} from "./social";

const SOCIAL_CACHE_CONTROL = "public, max-age=5, s-maxage=30, stale-while-revalidate=120";

function noQuery(url: URL) {
  if (url.search) throw new HttpError(400, "INVALID_QUERY");
}

function page(url: URL, withKind = false) {
  for (const [key] of url.searchParams) {
    if (
      !(key === "after" || key === "limit" || (withKind && (key === "kind" || key === "view"))) ||
      url.searchParams.getAll(key).length !== 1
    ) {
      throw new HttpError(400, "INVALID_QUERY");
    }
  }
  const after = url.searchParams.get("after") ?? "";
  const rawLimit = url.searchParams.get("limit") ?? "20";
  if ((after && !uuid.test(after)) || !/^[1-9]\d?$/.test(rawLimit) || Number(rawLimit) > 30) {
    throw new HttpError(400, "INVALID_PAGE");
  }
  return { after, limit: Number(rawLimit) };
}

function publicationId(id: string) {
  if (!uuid.test(id)) throw new HttpError(404, "NOT_FOUND");
  return id;
}

function hasControlCharacters(text: string, multiline = false) {
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (multiline && (code === 9 || code === 10 || code === 13)) continue;
    if (code < 32 || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

export async function publicGameSocialRoutes(
  request: Request,
  db: D1Database,
  env?: TrafficCacheEnv,
  ctx?: ExecutionContext,
) {
  if (!["GET", "HEAD"].includes(request.method)) return null;
  const url = new URL(request.url);
  const social = /^\/v1\/games\/feed\/([^/]+)\/social$/.exec(url.pathname);
  if (social) {
    noQuery(url);
    const pubId = publicationId(social[1] ?? "");
    const socialTtl = parseEdgeTtl(env?.PUBLIC_EDGE_CACHE_SECONDS, 60);
    return withPublicEdgeCache(
      request,
      socialTtl,
      () => gameSocial(db, pubId, null),
      ctx,
      SOCIAL_CACHE_CONTROL,
    );
  }
  const author = /^\/v1\/games\/creators\/([^/]+)$/.exec(url.pathname);
  if (author) {
    const id = author[1] ?? "";
    if (!isCreatorId(id)) throw new HttpError(404, "NOT_FOUND");
    const { after, limit } = page(url);
    const authorTtl = parseEdgeTtl(env?.PUBLIC_EDGE_CACHE_SECONDS, 60);
    // 校验后再归一化。显式默认值和不同参数顺序复用相同的公开页及回源任务。
    const query = new URLSearchParams();
    if (after) query.set("after", after);
    if (limit !== 20) query.set("limit", String(limit));
    url.search = query.toString();
    return withPublicEdgeCache(
      request,
      authorTtl,
      () => creatorWorks(db, id, after, limit),
      ctx,
      SOCIAL_CACHE_CONTROL,
      undefined,
      url.href,
    );
  }
  return null;
}

export async function privateGameSocialRoutes(
  request: Request,
  db: D1Database,
  principal: string,
  ctx?: ExecutionContext,
) {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname === "/v1/me/game-creator") {
    noQuery(url);
    if (request.method === "GET") return json({ creator: await ownCreator(db, principal) });
    if (request.method === "PUT") {
      const body = await readJson(request);
      exactFields(body, ["displayName", "bio"]);
      if (
        typeof body.displayName !== "string" ||
        body.displayName.trim().length < 1 ||
        body.displayName.trim().length > 48 ||
        hasControlCharacters(body.displayName) ||
        typeof body.bio !== "string" ||
        body.bio.trim().length > 200 ||
        hasControlCharacters(body.bio, true)
      ) {
        throw new HttpError(400, "INVALID_CREATOR_PROFILE");
      }
      const creator = await updateCreator(db, principal, body.displayName.trim(), body.bio.trim());
      if (creator)
        await purgePublicPages(url.origin, { kind: "profile", creatorId: creator.id }, ctx);
      return json({ creator });
    }
  }
  if (pathname === "/v1/me/game-social" && request.method === "GET") {
    const { after, limit } = page(url, true);
    const kind = url.searchParams.get("kind") ?? "";
    if (!isSocialKind(kind)) throw new HttpError(400, "INVALID_GAME_SOCIAL_KIND");
    return json(await socialLibrary(db, principal, kind, after, limit, cardsRequested(url)));
  }
  const social = /^\/v1\/me\/games\/([^/]+)\/social(?:\/([^/]+))?$/.exec(pathname);
  if (social) {
    noQuery(url);
    const id = publicationId(social[1] ?? "");
    const kind = social[2] ?? "";
    if (!kind && request.method === "GET") return json(await gameSocial(db, id, principal));
    if (isSocialKind(kind) && request.method === "PUT") {
      const body = await readJson(request);
      exactFields(body, ["enabled"]);
      if (typeof body.enabled !== "boolean") throw new HttpError(400, "INVALID_GAME_SOCIAL_STATE");
      const updated = await setGameSocial(db, id, principal, kind, body.enabled);
      await purgePublicPages(
        url.origin,
        {
          kind: "social",
          pubId: id,
          creatorId: kind === "follow" ? updated.creator.id : null,
        },
        ctx,
      );
      return json(updated);
    }
    throw new HttpError(404, "NOT_FOUND");
  }
  return null;
}
