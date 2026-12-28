import { creatorIdForPublication } from "../games/social";

/** 公开只读接口的 ETag（304）、边缘 SWR 后台刷新及发布/下架本机房即时失效。 */
export interface TrafficCacheEnv {
  PUBLIC_EDGE_CACHE_SECONDS?: string;
}

const MAX_IF_NONE_MATCH_LENGTH = 512;
const INTERNAL_FRESH_UNTIL = "X-Edge-Fresh-Until";
const INTERNAL_DOWNSTREAM_CC = "X-Downstream-Cache-Control";

// 只为原生客户端的四个固定 URL 分桶。内部键不属于公开路由，不能由查询参数伪造。
const NATIVE_FEED_QUERIES = [
  "?limit=20",
  "?limit=20&orientation=landscape",
  "?limit=20&orientation=portrait",
  "?limit=20&orientation=adaptive",
];
export const tupleFeedPaths: ReadonlyMap<string, string> = new Map(
  NATIVE_FEED_QUERIES.map((query) => [query, `/v1/games/feed/.tuples-v1${query}`]),
);

export function parseEdgeTtl(raw: string | undefined, maxSeconds: number): number {
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return 0;
  return Math.min(parsed, maxSeconds);
}

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const SHARED_TEXT_ENCODER = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += HEX_BYTE[bytes[i] ?? 0];
  }
  return out;
}

export async function etagOf(payload: string | Uint8Array): Promise<string> {
  const bytes = typeof payload === "string" ? SHARED_TEXT_ENCODER.encode(payload) : payload;
  const view =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", view);
  return `"${bytesToHex(new Uint8Array(digest, 0, 16))}"`;
}

function normalizeTag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
}

export function ifNoneMatch(request: Request, etag: string): boolean {
  if (!["GET", "HEAD"].includes(request.method)) return false;
  const header = request.headers.get("if-none-match");
  if (!header || header.length > MAX_IF_NONE_MATCH_LENGTH) return false;
  if (header === etag || header.trim() === "*") return true;
  const target = normalizeTag(etag);
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i] ?? "";
    if (ch === '"') inQuotes = !inQuotes;
    if (ch === "," && !inQuotes) {
      if (normalizeTag(current) === target) return true;
      current = "";
    } else {
      current += ch;
    }
  }
  return normalizeTag(current) === target;
}

export function notModified(headers: HeadersInit): Response {
  const filtered = new Headers(headers);
  filtered.delete("Content-Type");
  filtered.delete("Content-Length");
  filtered.delete(INTERNAL_FRESH_UNTIL);
  filtered.delete(INTERNAL_DOWNSTREAM_CC);
  return new Response(null, { status: 304, headers: filtered });
}

// 只允许由完整正文一起生成字节和强标签；请求头、缓存策略和流始终按请求构建。
export class PublicJsonBody {
  private constructor(
    readonly bytes: Uint8Array,
    readonly etag: string,
  ) {}

  static encode(value: unknown) {
    return PublicJsonBody.fromEncodedJson(SHARED_TEXT_ENCODER.encode(JSON.stringify(value)));
  }

  static async fromEncodedJson(bytes: Uint8Array) {
    return new PublicJsonBody(bytes, await etagOf(bytes));
  }
}

// 已重新核实源数据，且标签来自该表示之前编码的完整正文。仅无边缘填充的条件请求可省去再编码。
export class RevalidatedJson {
  constructor(
    readonly etag: string,
    readonly encode: () => Promise<PublicJsonBody>,
  ) {}
}

interface PublicJson extends PublicJsonBody {
  cacheControl: string;
}

interface Flight {
  result: Promise<PublicJson>;
  writing?: Promise<void>;
}

// 跨请求只共享公开 JSON 字节与标量，不共享绑定请求上下文的流或 Response。
const flights = new Map<string, Flight>();
const MAX_FLIGHTS = 32;

async function encodePublicJson(value: unknown, cacheControl: string): Promise<PublicJson> {
  const resolved = value instanceof RevalidatedJson ? await value.encode() : value;
  const body =
    resolved instanceof PublicJsonBody ? resolved : await PublicJsonBody.encode(resolved);
  return { bytes: body.bytes, etag: body.etag, cacheControl };
}

function publicHeaders(data: Pick<PublicJson, "etag" | "cacheControl">) {
  return new Headers({
    "Content-Type": "application/json",
    "Cache-Control": data.cacheControl,
    "X-Content-Type-Options": "nosniff",
    ETag: data.etag,
  });
}

// 仅在本次请求需要正文时投影；共享字节只读，命中的边缘流由投影消费或取消。
type JsonProjection = (
  headers: Headers,
  body: Uint8Array | ReadableStream | null,
) => Promise<Response>;

function serveJson(request: Request, data: PublicJson, project?: JsonProjection, miss = false) {
  const headers = publicHeaders(data);
  if (miss) headers.set("X-Traffic-Cache", "MISS");
  if (ifNoneMatch(request, data.etag)) return notModified(headers);
  if (request.method === "HEAD") return new Response(null, { headers });
  return project ? project(headers, data.bytes) : new Response(data.bytes, { headers });
}

export function defaultEdgeCache(): Cache | null {
  const storage = (globalThis as { caches?: { default?: Cache } }).caches;
  return storage?.default ?? null;
}

function fill(
  cache: Cache,
  key: Request,
  seconds: number,
  load: () => Promise<unknown>,
  cacheControl: string,
  ctx?: ExecutionContext,
) {
  const existing = flights.get(key.url);
  if (existing) return existing.result;
  const flight: Flight = { result: load().then((value) => encodePublicJson(value, cacheControl)) };
  flights.set(key.url, flight);
  const done = flight.result
    .then(async (data) => {
      // 发布、下架或互动成功后，旧查询即便较晚返回也不能回填。
      if (flights.get(key.url) !== flight) return;
      const headers = publicHeaders(data);
      headers.set(INTERNAL_DOWNSTREAM_CC, data.cacheControl);
      headers.set(INTERNAL_FRESH_UNTIL, String(Date.now() + seconds * 1000));
      headers.set("Cache-Control", `public, s-maxage=${seconds + Math.min(seconds * 5, 600)}`);
      flight.writing = cache.put(key, new Response(data.bytes, { headers })).catch(() => {});
      await flight.writing;
    })
    .catch(() => {})
    .finally(() => {
      if (flights.get(key.url) === flight) flights.delete(key.url);
    });
  if (ctx) ctx.waitUntil(done);
  else void done;
  return flight.result;
}

export async function withPublicEdgeCache(
  request: Request,
  freshSeconds: number,
  load: () => Promise<unknown>,
  ctx?: ExecutionContext,
  cacheControl = "public, max-age=5, s-maxage=60, stale-while-revalidate=300",
  project?: JsonProjection,
  cacheUrl = request.url,
): Promise<Response> {
  const cache =
    freshSeconds > 0 && ["GET", "HEAD"].includes(request.method) ? defaultEdgeCache() : null;
  if (!cache) {
    const value = await load();
    if (value instanceof RevalidatedJson && ifNoneMatch(request, value.etag)) {
      return notModified(publicHeaders({ etag: value.etag, cacheControl }));
    }
    return serveJson(request, await encodePublicJson(value, cacheControl), project);
  }
  const key = new Request(cacheUrl);
  const hit = await cache.match(key);
  if (!hit) {
    const data =
      flights.size >= MAX_FLIGHTS && !flights.has(key.url)
        ? await encodePublicJson(await load(), cacheControl)
        : await fill(cache, key, freshSeconds, load, cacheControl, ctx);
    return serveJson(request, data, project, true);
  }
  const freshUntil = Number(hit.headers.get(INTERNAL_FRESH_UNTIL) ?? "0");
  const isStale = freshUntil > 0 && Date.now() >= freshUntil;
  if (isStale && flights.size < MAX_FLIGHTS && !flights.has(key.url)) {
    void fill(cache, key, freshSeconds, load, cacheControl, ctx).catch(() => {});
  }
  const headers = new Headers(hit.headers);
  const downstreamCc = headers.get(INTERNAL_DOWNSTREAM_CC);
  if (downstreamCc) headers.set("Cache-Control", downstreamCc);
  headers.delete(INTERNAL_FRESH_UNTIL);
  headers.delete(INTERNAL_DOWNSTREAM_CC);
  headers.set("X-Traffic-Cache", isStale ? "STALE" : "HIT");
  const etag = headers.get("ETag");
  const unchanged = etag && ifNoneMatch(request, etag);
  if (unchanged || request.method === "HEAD") {
    await hit.body?.cancel();
    return unchanged ? notModified(headers) : new Response(null, { headers });
  }
  return project ? project(headers, hit.body) : new Response(hit.body, { headers });
}

export async function maybePurgePublicEdgeCache(
  request: Request,
  response: Response,
  ctx?: ExecutionContext,
  db?: D1Database,
): Promise<void> {
  if (response.status >= 300 || !["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
    return;
  }
  const cache = defaultEdgeCache();
  if (!cache) return;

  const url = new URL(request.url);
  const { origin, pathname } = url;
  const targets: string[] = [];
  const addCreatorTargets = (creatorId: unknown) => {
    if (typeof creatorId === "string" && /^[0-9a-f]{32}$/.test(creatorId)) {
      targets.push(`/v1/games/creators/${creatorId}`, `/v1/games/creators/${creatorId}?limit=20`);
    }
  };

  const publishMatch = /^\/v1\/game-versions\/[0-9a-f-]{36}\/publish$/.test(pathname);
  const gamePubMatch = /^\/v1\/game-publications\/([0-9a-f-]{36})\/unlist$/.exec(pathname);
  if (publishMatch || gamePubMatch) {
    targets.push(
      "/v1/games/feed",
      "/v1/games/feed?limit=1",
      "/v1/games/feed?limit=10",
      ...NATIVE_FEED_QUERIES.map((query) => `/v1/games/feed${query}`),
      ...tupleFeedPaths.values(),
      "/v1/games/feed?limit=10&orientation=landscape",
      "/v1/games/feed?limit=10&orientation=portrait",
      "/v1/games/feed?limit=10&view=cards",
      "/v1/games/feed?limit=10&view=cards&orientation=landscape",
      "/v1/games/feed?limit=10&view=cards&orientation=portrait",
    );
    let pubId: string | null = null;
    if (gamePubMatch) {
      pubId = gamePubMatch[1] ?? null;
    } else if (publishMatch) {
      const published = (await response
        .clone()
        .json()
        .catch(() => null)) as { id?: unknown } | null;
      if (typeof published?.id === "string" && /^[0-9a-f-]{36}$/.test(published.id)) {
        pubId = published.id;
      }
    }
    if (pubId) {
      const detail = `/v1/games/feed/${pubId}`;
      targets.push(detail, `${detail}?view=cards`, `${detail}/social`);
      if (db) addCreatorTargets(await creatorIdForPublication(db, pubId).catch(() => null));
    }
  }
  const socialMutMatch = /^\/v1\/me\/games\/([0-9a-f-]{36})\/social\/(like|bookmark|follow)$/.exec(
    pathname,
  );
  if (socialMutMatch) {
    targets.push(`/v1/games/feed/${socialMutMatch[1]}/social`);
    if (socialMutMatch[2] === "follow") {
      const updated = (await response
        .clone()
        .json()
        .catch(() => null)) as { creator?: { id?: unknown } } | null;
      addCreatorTargets(updated?.creator?.id);
    }
  }
  if (pathname === "/v1/me/game-creator" && request.method === "PUT") {
    const updated = (await response
      .clone()
      .json()
      .catch(() => null)) as { creator?: { id?: unknown } } | null;
    addCreatorTargets(updated?.creator?.id);
  }

  if (!targets.length) return;
  const deletions = Promise.all(
    targets.map(async (p) => {
      const key = new Request(`${origin}${p}`);
      const pending = flights.get(key.url);
      flights.delete(key.url);
      if (pending?.writing) await pending.writing;
      await cache.delete(key).catch(() => {});
    }),
  );
  if (ctx && !publishMatch && !gamePubMatch) ctx.waitUntil(deletions);
  else await deletions;
}
