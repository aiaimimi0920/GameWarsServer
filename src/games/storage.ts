import { HttpError, json } from "../http";
import { defaultEdgeCache, ifNoneMatch, notModified } from "../traffic/cache";
import { inspectMp4DurationMs, MAX_GAME_BLOB_BYTES, safeGamePath } from "./manifest";
import { publishedFile } from "./published-file";
import {
  downloadRange,
  joinPrefix,
  joinWhole,
  MIN_WARM_RANGE_BYTES,
  openPrefix,
  openWindow,
  SMALL_BLOB_BYTES,
  sharedProbe,
  warmRangeOffset,
} from "./range";
import { cachedBody, matchTail, warmRange } from "./range-tail";
import { sha256HexFromBytes } from "./saves";
import { MAX_SHARED_BYTES, openSmallBlob, pendingSmallBlob } from "./small-blob";

const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_EDGE_CACHED_BLOB_BYTES = 16 * 1024 * 1024;
let pendingCacheBytes = 0;
const warmingBlobs = new Set<string>();
const SHARED_ENCODER = new TextEncoder();

function exactInput(size: number): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;
  let tail: Uint8Array | undefined;
  return new TransformStream({
    transform(chunk, output) {
      if (!chunk.byteLength) return;
      seen += chunk.byteLength;
      if (seen > size) throw new HttpError(400, "BLOB_SIZE_MISMATCH");
      if (seen === size) {
        tail = chunk.slice(-1);
        if (chunk.byteLength > 1) output.enqueue(chunk.subarray(0, -1));
      } else {
        output.enqueue(chunk);
      }
    },
    flush(output) {
      if (seen !== size || !tail) throw new HttpError(400, "BLOB_SIZE_MISMATCH");
      output.enqueue(tail);
    },
  });
}

async function inspectStoredMp4Duration(
  bucket: R2Bucket,
  key: string,
  totalSize: number,
): Promise<number> {
  // 相邻 box 头和 mvhd 通常落在同一个小窗口；跳过大 mdat 时重新定位。
  let start = 0;
  let window = new Uint8Array(0);
  return inspectMp4DurationMs(totalSize, async (offset, length) => {
    if (offset < start || offset + length > start + window.length) {
      const size = Math.min(4096, totalSize - offset);
      const slice = await bucket.get(key, { range: { offset, length: size } });
      if (!slice) throw new HttpError(409, "BLOB_STORAGE_MISSING");
      window = new Uint8Array(await slice.arrayBuffer());
      if (window.length !== size) throw new HttpError(422, "INVALID_CLIP_MP4");
      start = offset;
    }
    return window.subarray(offset - start, offset - start + length);
  });
}

export async function uploadGameBlob(
  request: Request,
  db: D1Database,
  bucket: R2Bucket,
  principal: string,
  gameId: string,
  versionId: string,
  sha256: string,
): Promise<Response> {
  if (!HEX64_RE.test(sha256)) throw new HttpError(400, "INVALID_BLOB_SHA256");
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/octet-stream") {
    throw new HttpError(415, "BINARY_REQUIRED");
  }
  const r2Key = `game-blobs/${sha256}`;
  const [declaredFile, existingObj] = await Promise.all([
    db
      .prepare(
        `SELECT f.sha256, MAX(f.size) AS size, MAX(f.content_type) AS content_type, v.state,
                MAX(b.sha256) AS blob_sha, MAX(b.duration_ms) AS blob_duration_ms
         FROM game_version_files f
         JOIN game_versions v ON v.id = f.version_id
         JOIN games g ON g.id = v.game_id
         LEFT JOIN game_blobs b ON b.sha256 = f.sha256
         WHERE v.id = ? AND v.game_id = ? AND g.owner = ? AND g.state = 'active' AND f.sha256 = ?
         GROUP BY f.sha256, v.state`,
      )
      .bind(versionId, gameId, principal, sha256)
      .first<{
        sha256: string;
        size: number;
        content_type: string;
        state: string;
        blob_sha: string | null;
        blob_duration_ms: number | null;
      }>(),
    bucket.head(r2Key),
  ]);
  if (!declaredFile) throw new HttpError(404, "NOT_FOUND");
  if (declaredFile.state !== "uploading") throw new HttpError(409, "VERSION_NOT_UPLOADING");

  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader === null) throw new HttpError(411, "CONTENT_LENGTH_REQUIRED");
  if (
    !/^[1-9][0-9]{0,8}$/.test(lengthHeader) ||
    Number(lengthHeader) !== declaredFile.size ||
    declaredFile.size > MAX_GAME_BLOB_BYTES
  ) {
    throw new HttpError(400, "BLOB_SIZE_MISMATCH");
  }

  const hasBlobRecord = declaredFile.blob_sha === sha256;
  let durationMs: number | null = declaredFile.blob_duration_ms ?? null;
  const deduplicated = !!(hasBlobRecord && existingObj && existingObj.size === declaredFile.size);

  if (deduplicated) {
    await request.body?.cancel();
  } else {
    if (!request.body) throw new HttpError(400, "UPLOAD_BODY_REQUIRED");
    if (!existingObj) {
      const fixed = new FixedLengthStream(declaredFile.size);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 180_000);
      const piped = request.body
        .pipeThrough(exactInput(declaredFile.size))
        .pipeTo(fixed.writable, { signal: controller.signal })
        .then(
          () => true,
          () => false,
        );
      try {
        let putResult: R2Object | null = null;
        try {
          putResult = await bucket.put(r2Key, fixed.readable, {
            onlyIf: new Headers({ "If-None-Match": "*" }),
            sha256,
            httpMetadata: { contentType: declaredFile.content_type },
          });
        } catch {
          controller.abort();
          await piped;
          throw new HttpError(400, "BLOB_CHECKSUM_OR_SIZE_MISMATCH");
        }
        const ok = await piped;
        if (putResult && !ok) {
          await bucket.delete(r2Key).catch(() => {});
          throw new HttpError(400, "BLOB_STREAM_INCOMPLETE");
        }
      } finally {
        clearTimeout(timer);
        controller.abort();
        await piped;
      }
    } else {
      await request.body.cancel();
    }

    if (declaredFile.content_type === "video/mp4") {
      try {
        durationMs = await inspectStoredMp4Duration(bucket, r2Key, declaredFile.size);
      } catch (error) {
        if (!hasBlobRecord) await bucket.delete(r2Key).catch(() => {});
        throw error;
      }
    }
  }

  const missing = db
    .prepare(
      `SELECT COUNT(DISTINCT f.sha256) AS cnt
       FROM game_version_files f
       LEFT JOIN game_blobs b ON b.sha256 = f.sha256
       WHERE f.version_id = ? AND b.sha256 IS NULL`,
    )
    .bind(versionId);
  const remaining = deduplicated
    ? await missing.first<{ cnt: number }>()
    : (
        await db.batch<{ cnt: number }>([
          db
            .prepare(
              `INSERT INTO game_blobs (sha256, size, content_type, duration_ms, created_at)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING`,
            )
            .bind(sha256, declaredFile.size, declaredFile.content_type, durationMs, Date.now()),
          missing,
        ])
      )[1]?.results[0];
  if (!remaining) throw new Error("MISSING_BLOB_COUNT");

  return json({
    sha256,
    size: declaredFile.size,
    contentType: declaredFile.content_type,
    durationMs,
    deduplicated,
    missingBlobCount: remaining.cnt,
  });
}

function gameSandboxCsp(origin: string): string {
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${origin} 'wasm-unsafe-eval'`,
    `style-src ${origin}`,
    `img-src ${origin} data: blob:`,
    `media-src ${origin} blob:`,
    `font-src ${origin} data:`,
    `connect-src ${origin}`,
    `frame-ancestors ${origin}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

async function respondWithGameBlob(
  request: Request,
  bucket: R2Bucket,
  file: { sha256: string; size: number; content_type: string },
  cacheControl: string,
  allowEdgeBlobCache = false,
  ctx?: ExecutionContext,
  isPrivatePreview = false,
): Promise<Response> {
  const origin = new URL(request.url).origin;
  const etag = `"${file.sha256.slice(0, 32)}"`;
  const contentType =
    file.content_type.startsWith("text/") || file.content_type === "application/json"
      ? `${file.content_type}; charset=utf-8`
      : file.content_type;
  const baseHeaders: Record<string, string> = {
    "Content-Type": contentType,
    ETag: etag,
    "X-GameWars-Content-Sha256": file.sha256,
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
  };
  if (isPrivatePreview) {
    baseHeaders["Referrer-Policy"] = "no-referrer";
    baseHeaders["X-Robots-Tag"] = "noindex, nofollow";
  }
  if (file.content_type === "text/html" || file.content_type === "image/svg+xml") {
    baseHeaders["Content-Security-Policy"] = gameSandboxCsp(origin);
    baseHeaders["Referrer-Policy"] = "no-referrer";
    baseHeaders["Permissions-Policy"] = "camera=(), microphone=(), geolocation=(), payment=()";
  }
  if (!request.headers.has("range") && ifNoneMatch(request, etag)) {
    return notModified(baseHeaders);
  }
  const range = downloadRange(request, file.size, file.sha256.slice(0, 32));
  // 播放器的 bytes=0- 等请求可能覆盖整块。对外仍是 206，内部复用完整 200 流和缓存键。
  const partial = range && range.length < file.size ? range : null;
  const shareable = file.size > 0 && file.size <= MAX_SHARED_BYTES;
  const requestedBytes = (data: ArrayBuffer) =>
    partial ? new Uint8Array(data, partial.offset, partial.length) : data;
  const contentRange = range
    ? `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`
    : null;
  const response = (
    body: ReadableStream | ArrayBuffer | Uint8Array | null,
    cache?: "HIT" | "MISS",
  ) =>
    new Response(body, {
      status: range ? 206 : 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(range?.length ?? file.size),
        ...(contentRange ? { "Content-Range": contentRange } : {}),
        ...(cache ? { "X-GameWars-Blob-Cache": cache } : {}),
      },
    });
  const r2Key = `game-blobs/${file.sha256}`;
  const canUseEdgeBlobCache = allowEdgeBlobCache && file.size <= MAX_EDGE_CACHED_BLOB_BYTES;
  const edgeCache = canUseEdgeBlobCache ? defaultEdgeCache() : null;
  // 发布状态和区间已按请求校验。回填中的同桶小块无需再次构造缓存键和查询边缘缓存。
  if (shareable && edgeCache && ctx && request.method === "GET" && !request.signal.aborted) {
    const pending = pendingSmallBlob(bucket, file);
    if (pending) return response(requestedBytes(await pending), "MISS");
  }
  const blobCacheKey = edgeCache
    ? new Request(`https://edge-blob.gamewars.internal/${file.sha256}`, { method: "GET" })
    : null;
  let edgeBlobIgnoredRange = false;

  if (edgeCache && blobCacheKey) {
    if (partial && request.method !== "HEAD" && file.size > 1024 * 1024) {
      const pending = matchTail(bucket, r2Key, edgeCache, blobCacheKey, file.size, partial);
      if (pending) {
        const tail = await pending;
        if (tail) return response(tail, "HIT");
      }
    }
    const lookup = partial
      ? new Request(blobCacheKey.url, {
          headers: { Range: `bytes=${partial.offset}-${partial.offset + partial.length - 1}` },
        })
      : blobCacheKey;
    const hit = await edgeCache.match(lookup);
    // Cache API 可能忽略 Range；不能把完整的 200 当作切片发送。
    if (
      hit?.body &&
      hit.status === (partial ? 206 : 200) &&
      hit.headers.get("Content-Range") === (partial ? contentRange : null) &&
      hit.headers.get("Content-Length") === String(range?.length ?? file.size)
    ) {
      if (request.method === "HEAD") await hit.body.cancel();
      return response(request.method === "HEAD" ? null : hit.body, "HIT");
    }
    if (hit) edgeBlobIgnoredRange = true;
    // 有的 POP 忽略 Range。仅对长度吻合的小整块在本地切片，其他情况精确回源。
    if (
      partial &&
      shareable &&
      hit?.body &&
      hit.status === 200 &&
      !hit.headers.has("Content-Range") &&
      hit.headers.get("Content-Length") === String(file.size)
    ) {
      const data = await hit.arrayBuffer();
      if (data.byteLength === file.size) return response(requestedBytes(data), "HIT");
    } else {
      await hit?.body?.cancel();
    }
  }

  if (request.method === "HEAD") {
    const head = await bucket.head(r2Key);
    if (!head) throw new HttpError(404, "NOT_FOUND");
    return response(null);
  }
  const cacheResponse = (body: ReadableStream | ArrayBuffer) =>
    cachedBody(body, file.size, contentType);
  const canWarm = () =>
    !warmingBlobs.has(file.sha256) && pendingCacheBytes + file.size <= MAX_EDGE_CACHED_BLOB_BYTES;
  const releaseWarm = () => {
    warmingBlobs.delete(file.sha256);
    pendingCacheBytes -= file.size;
  };
  if (
    shareable &&
    edgeCache &&
    blobCacheKey &&
    ctx &&
    (!partial || (!edgeBlobIgnoredRange && !request.signal.aborted))
  ) {
    // match 等待期间其他请求也可能刚发起回源。
    const pending = pendingSmallBlob(bucket, file);
    if (pending) return response(requestedBytes(await pending), "MISS");
    const read = canWarm() && openSmallBlob(bucket, r2Key, file, !!partial);
    if (read) {
      warmingBlobs.add(file.sha256);
      pendingCacheBytes += file.size;
      ctx.waitUntil(
        read.bytes
          .then((data) => edgeCache.put(blobCacheKey, cacheResponse(data)))
          .catch(() => {})
          .finally(() => {
            read.release();
            releaseWarm();
          }),
      );
      return response(
        partial ? requestedBytes(await read.bytes) : (await read.streams).clientBody,
        "MISS",
      );
    }
  }
  if (allowEdgeBlobCache && ctx && partial && !shareable && !request.signal.aborted) {
    const joined =
      file.size > SMALL_BLOB_BYTES
        ? sharedProbe(ctx, bucket, r2Key, file.size, partial)
        : joinWhole(bucket, r2Key, file.size, partial);
    if (joined) return response(await joined, edgeCache ? "MISS" : undefined);
  }
  // 半窗大小的探测也可加入在途首窗；只有达到完整门槛的起始请求能发起回填。
  if (
    partial &&
    partial.length * 2 >= MIN_WARM_RANGE_BYTES &&
    partial.length <= SMALL_BLOB_BYTES &&
    file.size > MAX_SHARED_BYTES &&
    edgeCache &&
    blobCacheKey &&
    ctx &&
    !edgeBlobIgnoredRange &&
    !request.signal.aborted
  ) {
    const joined = joinPrefix(bucket, r2Key, file.size, partial);
    if (joined) return response(await joined, "MISS");
    if (partial.offset === 0 && partial.length >= MIN_WARM_RANGE_BYTES && canWarm()) {
      warmingBlobs.add(file.sha256);
      pendingCacheBytes += file.size;
      try {
        const prefix = await openPrefix(
          ctx,
          bucket,
          r2Key,
          file.size,
          partial.length,
          request.signal,
        );
        const result = response(prefix.readable, "MISS");
        const put =
          prefix.cacheBody && edgeCache.put(blobCacheKey, cacheResponse(prefix.cacheBody));
        // 慢客户端也计入预算。管道失败会传给响应流；缓存写入仍是尽力而为。
        ctx.waitUntil(Promise.allSettled([prefix.done, prefix.bytes, put]).finally(releaseWarm));
        return result;
      } catch (error) {
        releaseWarm();
        throw error;
      }
    }
  }
  const opening =
    allowEdgeBlobCache && ctx && file.size > MAX_SHARED_BYTES && !request.signal.aborted
      ? openWindow(ctx, bucket, r2Key, file.size, partial)
      : undefined;
  const object = await (opening ??
    (partial ? bucket.get(r2Key, { range: partial }) : bucket.get(r2Key)));
  if (!object) throw new HttpError(404, "NOT_FOUND");
  if (object.body instanceof ArrayBuffer || object.body instanceof Uint8Array)
    return response(object.body, edgeCache ? "MISS" : undefined);
  if (partial) {
    // 缓存查找和并发合并不受回填阈值影响。
    if (
      edgeCache &&
      blobCacheKey &&
      ctx &&
      !request.signal.aborted &&
      !edgeBlobIgnoredRange &&
      canWarm()
    ) {
      const start = warmRangeOffset(bucket, r2Key, file.size, partial);
      if (start !== null) {
        warmingBlobs.add(file.sha256);
        pendingCacheBytes += file.size;
        const warmJob = warmRange(
          ctx,
          bucket,
          r2Key,
          edgeCache,
          blobCacheKey,
          file.size,
          contentType,
          start,
        )
          .catch(() => {})
          .finally(releaseWarm);
        ctx.waitUntil(warmJob);
      }
    }
    return response(object.body, edgeCache ? "MISS" : undefined);
  }
  // 按整个文件预留并行回填预算；超出预算直接流式返回，不创建额外分支。
  if (edgeCache && blobCacheKey && ctx && canWarm()) {
    const [clientBody, cacheBody] = object.body.tee();
    warmingBlobs.add(file.sha256);
    pendingCacheBytes += file.size;
    const putJob = edgeCache
      .put(blobCacheKey, cacheResponse(cacheBody))
      .catch(() => {})
      .finally(releaseWarm);
    ctx.waitUntil(putJob);
    return response(clientBody, "MISS");
  }
  return response(object.body, range && edgeCache ? "MISS" : undefined);
}

export async function streamPublishedGameFile(
  request: Request,
  db: D1Database,
  bucket: R2Bucket,
  pubId: string,
  rawPath: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  const file = await publishedFile(db, pubId, safeGamePath(rawPath));
  return respondWithGameBlob(request, bucket, file, "public, no-cache", true, ctx);
}

export async function streamPreviewGameFile(
  request: Request,
  db: D1Database,
  bucket: R2Bucket,
  ticket: string,
  rawPath: string,
): Promise<Response> {
  if (!HEX64_RE.test(ticket)) throw new HttpError(404, "NOT_FOUND");
  const cleanPath = safeGamePath(rawPath);
  const ticketHash = await sha256HexFromBytes(SHARED_ENCODER.encode(ticket));
  const file = await db
    .prepare(
      `SELECT f.sha256, f.size, f.content_type
       FROM game_preview_tickets t
       JOIN game_versions v ON v.id = t.version_id
       JOIN games g ON g.id = v.game_id
       JOIN game_version_files f ON f.version_id = v.id AND f.path = ?
       WHERE t.ticket_sha256 = ? AND t.expires_at > ? AND g.state = 'active'`,
    )
    .bind(cleanPath, ticketHash, Date.now())
    .first<{ sha256: string; size: number; content_type: string }>();
  if (!file) throw new HttpError(404, "NOT_FOUND");
  return respondWithGameBlob(request, bucket, file, "private, no-store", false, undefined, true);
}
