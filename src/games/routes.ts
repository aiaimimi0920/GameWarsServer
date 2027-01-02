import { exactFields, HttpError, readJson, revision, uuid } from "../http";
import { parseEdgeTtl, type TrafficCacheEnv, withPublicEdgeCache } from "../traffic/cache";
import { publicFeed, publicFeedItem } from "./feed-delta";
import {
  parseGameControls,
  parseGameLabel,
  parseGameOrientation,
  parseGameSlug,
  parseGameSummary,
  parseGameTitle,
  validateGameBundleInput,
} from "./manifest";
import { createGame, createGameVersion, submitGameVersion } from "./mutations";
import type { ReviewConfig } from "./policy";
import {
  getGameVersionDetail,
  listMyGames,
  listOwnerGameVersions,
  listPendingGameReviews,
} from "./records";
import {
  createGamePreviewTicket,
  publishGameVersion,
  reviewGameVersion,
  unlistGamePublication,
} from "./review-publish";
import { deleteGameSave, getGameSave, listGameSaves, putGameSave } from "./saves";
import { streamPreviewGameFile, streamPublishedGameFile, uploadGameBlob } from "./storage";

export interface GameEnv extends ReviewConfig, TrafficCacheEnv {
  DB: D1Database;
  OBJECTS: R2Bucket;
}

function uploadView(url: URL, view: "upload" | "ack"): boolean {
  if (!url.search) return false;
  if (url.search !== `?view=${view}`) throw new HttpError(400, "INVALID_QUERY");
  return true;
}

export async function publicGameRoutes(
  request: Request,
  url: URL,
  env: GameEnv,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  if (!["GET", "HEAD"].includes(request.method)) return null;

  if (url.pathname === "/v1/games/feed") {
    return publicFeed(request, url, env.DB, parseEdgeTtl(env.PUBLIC_EDGE_CACHE_SECONDS, 300), ctx);
  }
  const feedMatch = /^\/v1\/games\/feed\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (feedMatch) {
    const pubId = feedMatch[1] ?? "";
    if (!uuid.test(pubId)) throw new HttpError(404, "NOT_FOUND");
    const cards = url.search === "?view=cards";
    if (url.search && !cards) throw new HttpError(400, "INVALID_QUERY");
    const publicTtl = parseEdgeTtl(env.PUBLIC_EDGE_CACHE_SECONDS, 300);
    return withPublicEdgeCache(request, publicTtl, () => publicFeedItem(env.DB, pubId, cards), ctx);
  }

  const playMatch = /^\/v1\/games\/play\/([0-9a-f-]{36})\/(.+)$/.exec(url.pathname);
  if (playMatch) {
    const pubId = playMatch[1] ?? "";
    const filePath = playMatch[2] ?? "";
    if (!uuid.test(pubId)) throw new HttpError(404, "NOT_FOUND");
    return streamPublishedGameFile(request, url, env.DB, env.OBJECTS, pubId, filePath, ctx);
  }

  const previewMatch = /^\/v1\/games\/preview\/([0-9a-f]{64})\/(.+)$/.exec(url.pathname);
  if (previewMatch) {
    return streamPreviewGameFile(
      request,
      url,
      env.DB,
      env.OBJECTS,
      previewMatch[1] ?? "",
      previewMatch[2] ?? "",
    );
  }
  return null;
}

export async function authenticatedGameRoutes(
  request: Request,
  url: URL,
  env: GameEnv,
  principal: string,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  const { pathname } = url;
  const method = request.method;
  const key = request.headers.get("idempotency-key") ?? "";

  if (pathname === "/v1/me/games" && method === "GET") {
    return listMyGames(env.DB, principal);
  }
  const saveListMatch = /^\/v1\/me\/games\/([0-9a-f-]{36})\/saves$/.exec(pathname);
  if (saveListMatch && method === "GET") {
    const gameId = saveListMatch[1] ?? "";
    if (!uuid.test(gameId)) throw new HttpError(404, "NOT_FOUND");
    return listGameSaves(env.DB, principal, gameId);
  }
  const saveSlotMatch = /^\/v1\/me\/games\/([0-9a-f-]{36})\/saves\/([^/]+)$/.exec(pathname);
  if (saveSlotMatch) {
    const gameId = saveSlotMatch[1] ?? "";
    const slot = decodeURIComponent(saveSlotMatch[2] ?? "");
    if (!uuid.test(gameId)) throw new HttpError(404, "NOT_FOUND");
    if (method === "GET") {
      return getGameSave(
        env.DB,
        env.OBJECTS,
        principal,
        gameId,
        slot,
        request.headers.get("X-GameWars-Known-Save"),
        request.headers.get("X-GameWars-Save-Delta") === "1",
        url.search === "?view=revision",
      );
    }
    if (method === "PUT") {
      return putGameSave(request, env.DB, env.OBJECTS, principal, gameId, slot, ctx);
    }
    if (method === "DELETE") {
      return deleteGameSave(request, env.DB, env.OBJECTS, principal, gameId, slot, ctx);
    }
  }

  if (pathname === "/v1/games" && method === "POST") {
    const body = await readJson(request);
    exactFields(body, ["slug", "title", "summary", "orientation", "controls"]);
    return createGame(env.DB, principal, key, {
      slug: parseGameSlug(body.slug),
      title: parseGameTitle(body.title),
      summary: parseGameSummary(body.summary),
      orientation: parseGameOrientation(body.orientation),
      controls: parseGameControls(body.controls),
    });
  }

  const gameVerListMatch = /^\/v1\/games\/([0-9a-f-]{36})\/versions$/.exec(pathname);
  if (gameVerListMatch) {
    const gameId = gameVerListMatch[1] ?? "";
    if (!uuid.test(gameId)) throw new HttpError(404, "NOT_FOUND");
    if (method === "GET") return listOwnerGameVersions(env.DB, gameId, principal);
    if (method === "POST") {
      const compact = uploadView(url, "upload");
      const body = await readJson(request, 256 * 1024);
      exactFields(body, ["label", "gameRevision", "manifest", "files"]);
      const bundle = validateGameBundleInput(body.manifest, body.files);
      return createGameVersion(
        env.DB,
        env,
        principal,
        key,
        gameId,
        parseGameLabel(body.label),
        revision(body.gameRevision),
        bundle,
        compact,
      );
    }
  }

  const blobPutMatch =
    /^\/v1\/games\/([0-9a-f-]{36})\/versions\/([0-9a-f-]{36})\/blobs\/([0-9a-f]{64})$/.exec(
      pathname,
    );
  if (blobPutMatch && method === "PUT") {
    const gameId = blobPutMatch[1] ?? "";
    const verId = blobPutMatch[2] ?? "";
    const sha = blobPutMatch[3] ?? "";
    if (!uuid.test(gameId) || !uuid.test(verId)) throw new HttpError(404, "NOT_FOUND");
    const ackOnly = uploadView(url, "ack");
    return uploadGameBlob(request, env.DB, env.OBJECTS, principal, gameId, verId, sha, ackOnly);
  }

  const submitMatch = /^\/v1\/games\/([0-9a-f-]{36})\/versions\/([0-9a-f-]{36})\/submit$/.exec(
    pathname,
  );
  if (submitMatch && method === "POST") {
    const gameId = submitMatch[1] ?? "";
    const verId = submitMatch[2] ?? "";
    if (!uuid.test(gameId) || !uuid.test(verId)) throw new HttpError(404, "NOT_FOUND");
    const compact = uploadView(url, "upload");
    const body = await readJson(request);
    exactFields(body, ["revision"]);
    return submitGameVersion(
      env.DB,
      env.OBJECTS,
      env,
      principal,
      key,
      gameId,
      verId,
      revision(body.revision),
      compact,
    );
  }

  if (pathname === "/v1/game-reviews" && method === "GET") {
    return listPendingGameReviews(env.DB, env, principal);
  }

  const verDetailMatch = /^\/v1\/game-versions\/([0-9a-f-]{36})$/.exec(pathname);
  if (verDetailMatch && method === "GET") {
    const verId = verDetailMatch[1] ?? "";
    if (!uuid.test(verId)) throw new HttpError(404, "NOT_FOUND");
    return getGameVersionDetail(env.DB, env, verId, principal);
  }

  const previewTicketMatch = /^\/v1\/game-versions\/([0-9a-f-]{36})\/preview-tickets$/.exec(
    pathname,
  );
  if (previewTicketMatch && method === "POST") {
    const verId = previewTicketMatch[1] ?? "";
    if (!uuid.test(verId)) throw new HttpError(404, "NOT_FOUND");
    return createGamePreviewTicket(env.DB, env, principal, verId);
  }

  const reviewMatch = /^\/v1\/game-versions\/([0-9a-f-]{36})\/review$/.exec(pathname);
  if (reviewMatch && method === "POST") {
    const verId = reviewMatch[1] ?? "";
    if (!uuid.test(verId)) throw new HttpError(404, "NOT_FOUND");
    const body = await readJson(request);
    exactFields(body, ["revision", "decision", "reason", "verifiedSliceIds"]);
    if (body.decision !== "approved" && body.decision !== "rejected") {
      throw new HttpError(400, "INVALID_REVIEW_DECISION");
    }
    if (
      typeof body.reason !== "string" ||
      body.reason.trim().length < 1 ||
      body.reason.length > 500
    ) {
      throw new HttpError(400, "INVALID_REVIEW_REASON");
    }
    if (!Array.isArray(body.verifiedSliceIds) || body.verifiedSliceIds.length > 8) {
      throw new HttpError(400, "INVALID_VERIFIED_SLICES");
    }
    const verifiedSliceIds = body.verifiedSliceIds.map((id) => parseGameSlug(id));
    return reviewGameVersion(env.DB, env, principal, key, verId, {
      revision: revision(body.revision),
      decision: body.decision,
      reason: body.reason.trim(),
      verifiedSliceIds,
    });
  }

  const publishMatch = /^\/v1\/game-versions\/([0-9a-f-]{36})\/publish$/.exec(pathname);
  if (publishMatch && method === "POST") {
    const verId = publishMatch[1] ?? "";
    if (!uuid.test(verId)) throw new HttpError(404, "NOT_FOUND");
    const body = await readJson(request);
    exactFields(body, ["revision"]);
    return publishGameVersion(env.DB, principal, key, verId, revision(body.revision), url.origin);
  }

  const unlistMatch = /^\/v1\/game-publications\/([0-9a-f-]{36})\/unlist$/.exec(pathname);
  if (unlistMatch && method === "POST") {
    const pubId = unlistMatch[1] ?? "";
    if (!uuid.test(pubId)) throw new HttpError(404, "NOT_FOUND");
    const body = await readJson(request);
    exactFields(body, ["revision"]);
    return unlistGamePublication(
      env.DB,
      principal,
      key,
      pubId,
      revision(body.revision),
      url.origin,
    );
  }

  if (
    pathname.startsWith("/v1/games") ||
    pathname.startsWith("/v1/game-versions") ||
    pathname.startsWith("/v1/game-reviews") ||
    pathname.startsWith("/v1/game-publications") ||
    pathname.startsWith("/v1/me/games")
  ) {
    throw new HttpError(404, "NOT_FOUND");
  }
  return null;
}
