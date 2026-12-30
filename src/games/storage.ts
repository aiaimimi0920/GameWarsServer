import { HttpError, json } from "../http";
import { defaultEdgeCache, ifNoneMatch, notModified } from "../traffic/cache";
import { blobCacheRequest, matchedBlobBody, probeBlobHead } from "./blob-head";
import { writeGameBlob } from "./blob-write";
import { inspectMp4DurationMs, MAX_GAME_BLOB_BYTES, safeGamePath } from "./manifest";
import { publishedFile } from "./published-file";
import {
  downloadRange,
  exactRange,
  joinPendingRead,
  joinPrefix,
  joinWhole,
  MIN_WARM_RANGE_BYTES,
  openPrefix,
  openWindow,
  pendingBlobPut,
  SMALL_BLOB_BYTES,
  sharedProbe,
  warmRangePlan,
} from "./range";
import {
  cachedBody,
  matchTail,
  prefixPlan,
  prepareTail,
  storeBlobSpan,
  streamRange,
} from "./range-tail";
import { sha256HexFromBytes } from "./saves";
import { MAX_SHARED_BYTES, openSmallBlob, pendingSmallBlob } from "./small-blob";

const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_EDGE_CACHED_BLOB_BYTES = 16 * 1024 * 1024;
let pendingCacheBytes = 0;
const warmingBlobs = new Set<string>();
const SHARED_ENCODER = new TextEncoder();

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
  ackOnly: boolean,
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
  const deduplicated = hasBlobRecord && !!existingObj;
  let created = false;
  if (existingObj) {
    if (!deduplicated && !request.body) throw new HttpError(400, "UPLOAD_BODY_REQUIRED");
    await request.body?.cancel();
    if (existingObj.size !== declaredFile.size) throw new HttpError(409, "BLOB_STORAGE_MISMATCH");
  } else {
    if (!request.body) throw new HttpError(400, "UPLOAD_BODY_REQUIRED");
    created = await writeGameBlob(bucket, r2Key, request.body, declaredFile);
  }

  if (!deduplicated && declaredFile.content_type === "video/mp4") {
    try {
      durationMs = await inspectStoredMp4Duration(bucket, r2Key, declaredFile.size);
    } catch (error) {
      if (created && !hasBlobRecord) await bucket.delete(r2Key).catch(() => {});
      throw error;
    }
  }

  const insert = deduplicated
    ? null
    : db
        .prepare(
          `INSERT INTO game_blobs (sha256, size, content_type, duration_ms, created_at)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING`,
        )
        .bind(sha256, declaredFile.size, declaredFile.content_type, durationMs, Date.now());
  // 并发上传按本地完成量显示进度；整版完整性仍由提审时的 D1 / R2 复核保证。
  if (ackOnly) {
    if (insert) await insert.run();
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  }

  const missing = db
    .prepare(
      `SELECT COUNT(DISTINCT f.sha256) AS cnt
       FROM game_version_files f
       LEFT JOIN game_blobs b ON b.sha256 = f.sha256
       WHERE f.version_id = ? AND b.sha256 IS NULL`,
    )
    .bind(versionId);
  const remaining = insert
    ? (await db.batch<{ cnt: number }>([insert, missing]))[1]?.results[0]
    : await missing.first<{ cnt: number }>();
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
  // HEAD 与 downloadRange 一致忽略 Range，仍按整块标签协商，避免命中后再查缓存或 R2。
  if ((request.method === "HEAD" || !request.headers.has("range")) && ifNoneMatch(request, etag)) {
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
  // 发布状态和区间已按请求校验。优先复用同桶正在写缓存且覆盖请求的副本，不等大流。
  const canJoin = edgeCache && ctx && request.method === "GET";
  if (canJoin && !request.signal.aborted) {
    const ready = pendingBlobPut(bucket, r2Key, file.size, partial);
    if (ready) return response(ready, "MISS");
    const pending = shareable && pendingSmallBlob(bucket, file);
    if (pending) return response(requestedBytes(await pending), "MISS");
  }
  if (request.method === "HEAD") {
    const owner = allowEdgeBlobCache && !request.signal.aborted ? ctx : undefined;
    return response(null, await probeBlobHead(bucket, r2Key, file, edgeCache, owner));
  }
  const blobCacheKey = edgeCache ? blobCacheRequest(file.sha256) : null;
  let edgeBlobIgnoredRange = false;

  if (edgeCache && blobCacheKey) {
    let sharedFailure: { error: unknown } | undefined;
    if (partial && file.size > 1024 * 1024) {
      const pending = matchTail(bucket, r2Key, edgeCache, blobCacheKey, file.size, partial);
      if (pending) {
        const tail = await pending;
        if (tail) return response(tail, "HIT");
      }
    }
    // 跨界读取可能未命中已缓存的尾段，子窗先查尾段，再尝试加入同桶在途窗口。
    if (!shareable && canJoin && !request.signal.aborted) {
      const pending = joinPendingRead(bucket, r2Key, file.size, partial);
      if (pending) {
        let bytes: Awaited<typeof pending> | undefined;
        try {
          bytes = await pending;
        } catch (error) {
          // 等待期间其他请求可能已回填整块。只补查缓存，未命中仍返回原错误，不重开 R2。
          if (request.signal.aborted) throw error;
          sharedFailure = { error };
        }
        if (bytes) return response(bytes, "MISS");
      }
    }
    const lookup = partial
      ? new Request(blobCacheKey.url, {
          headers: { Range: `bytes=${partial.offset}-${partial.offset + partial.length - 1}` },
        })
      : blobCacheKey;
    const hit = await edgeCache.match(lookup);
    const body = matchedBlobBody(hit, range?.length ?? file.size, partial ? contentRange : null);
    if (body) return response(body, "HIT");
    if (hit) edgeBlobIgnoredRange = true;
    // 有的 POP 忽略 Range。仅对长度吻合的小整块在本地切片，其他情况精确回源。
    if (partial && shareable && hit && matchedBlobBody(hit, file.size, null)) {
      const data = await hit.arrayBuffer();
      if (data.byteLength === file.size) return response(requestedBytes(data), "HIT");
    } else {
      await hit?.body?.cancel();
    }
    if (sharedFailure) throw sharedFailure.error;
    // match 期间另一请求可能已收完副本，但 put 还没有对外可见。
    if (canJoin && !request.signal.aborted) {
      const ready = pendingBlobPut(bucket, r2Key, file.size, partial);
      if (ready) return response(ready, "MISS");
    }
  }

  const canWarm = () =>
    !warmingBlobs.has(file.sha256) && pendingCacheBytes + file.size <= MAX_EDGE_CACHED_BLOB_BYTES;
  const releaseWarm = () => {
    warmingBlobs.delete(file.sha256);
    pendingCacheBytes -= file.size;
  };
  if (shareable && edgeCache && blobCacheKey && ctx && (!partial || !request.signal.aborted)) {
    // 等待 match 时可能已有整块回源。边缘 Range 失效时只加入不超过两倍的读，不新开整块。
    const ignored = edgeBlobIgnoredRange ? partial : null;
    const pending = (!ignored || ignored.length * 2 >= file.size) && pendingSmallBlob(bucket, file);
    if (pending) return response(requestedBytes(await pending), "MISS");
    const read =
      !ignored && canWarm() && openSmallBlob(bucket, r2Key, file, partial, request.signal);
    if (read) {
      warmingBlobs.add(file.sha256);
      pendingCacheBytes += file.size;
      ctx.waitUntil(
        read.bytes
          .then((data) => edgeCache.put(blobCacheKey, cachedBody(data, file.size, contentType)))
          .catch(() => {})
          .finally(() => {
            read.release();
            releaseWarm();
          }),
      );
      return response(
        partial || !read.streams
          ? requestedBytes(await read.bytes)
          : (await read.streams).clientBody,
        "MISS",
      );
    }
  }
  if (allowEdgeBlobCache && ctx && partial && !shareable && !request.signal.aborted) {
    const joined =
      file.size > SMALL_BLOB_BYTES
        ? sharedProbe(bucket, r2Key, file.size, partial, ctx)
        : joinWhole(bucket, r2Key, file.size, partial);
    if (joined) return response(await joined, edgeCache ? "MISS" : undefined);
  }
  // 首窗与整块回填、后半段跳读与尾段回填共用一次读取。大窗只截流，不登记在途副本。
  if (
    partial &&
    partial.length * 2 >= MIN_WARM_RANGE_BYTES &&
    file.size > MAX_SHARED_BYTES &&
    edgeCache &&
    blobCacheKey &&
    ctx &&
    !edgeBlobIgnoredRange &&
    !request.signal.aborted
  ) {
    const joined = joinPrefix(bucket, r2Key, file.size, partial);
    if (joined) return response(await joined, "MISS");
    const plan =
      partial.length >= MIN_WARM_RANGE_BYTES &&
      canWarm() &&
      prefixPlan(bucket, r2Key, file.size, partial);
    if (plan) {
      warmingBlobs.add(file.sha256);
      pendingCacheBytes += file.size;
      try {
        const prepared =
          plan === true
            ? undefined
            : prepareTail(ctx, bucket, r2Key, edgeCache, blobCacheKey, plan, partial);
        const prefix = await openPrefix(
          ctx,
          bucket,
          r2Key,
          file.size,
          partial,
          request.signal,
          prepared,
        );
        const result = response(prefix.readable, "MISS");
        const span = { size: file.size, start: partial.offset };
        const put =
          prefix.cacheBody &&
          Promise.resolve(prefix.cacheBody).then((body) =>
            storeBlobSpan(bucket, r2Key, edgeCache, blobCacheKey, span, contentType, body),
          );
        // 慢客户端也计入预算。管道失败会传给响应流；缓存写入仍是尽力而为。
        ctx.waitUntil(Promise.allSettled([prefix.done, prefix.bytes, put]).finally(releaseWarm));
        return result;
      } catch (error) {
        releaseWarm();
        throw error;
      }
    }
  }
  // 能直接共享的小块已在上方返回。读槽满或边缘 Range 失效时也可合并精确回源；
  // 不用回填字节预算推断读槽状态。发起者保留流，等 R2 返回后再按原规则复查预算。
  const opening =
    allowEdgeBlobCache &&
    ctx &&
    !request.signal.aborted &&
    (file.size > MAX_SHARED_BYTES || (shareable && request.method === "GET"))
      ? openWindow(ctx, bucket, r2Key, file.size, partial)
      : undefined;
  const object = await (opening ??
    (partial ? bucket.get(r2Key, { range: partial }) : bucket.get(r2Key)));
  if (!object) throw new HttpError(404, "NOT_FOUND");
  if (object.body instanceof ArrayBuffer || object.body instanceof Uint8Array)
    return response(object.body, edgeCache && (!shareable || range) ? "MISS" : undefined);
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
      const start = warmRangePlan(bucket, r2Key, file.size, partial);
      if (start !== null) {
        if (
          (start === "suffix" || (start > 0 && start === partial.offset)) &&
          !opening &&
          (!("size" in object) || !exactRange(object, file.size, partial))
        ) {
          await object.body.cancel();
          throw new HttpError(503, "SERVICE_UNAVAILABLE");
        }
        warmingBlobs.add(file.sha256);
        pendingCacheBytes += file.size;
        try {
          const stream = streamRange(
            ctx,
            bucket,
            r2Key,
            edgeCache,
            blobCacheKey,
            { size: file.size, ...partial },
            contentType,
            start,
            object.body,
            "shared" in object ? object.shared : undefined,
          );
          const result = response(stream.readable, "MISS");
          ctx.waitUntil(stream.done.finally(releaseWarm));
          return result;
        } catch (error) {
          releaseWarm();
          throw error;
        }
      }
    }
    return response(object.body, edgeCache ? "MISS" : undefined);
  }
  // 按整个文件预留并行回填预算；超出预算直接流式返回，不创建额外分支。
  if (edgeCache && blobCacheKey && ctx && canWarm()) {
    // 有并发整读时直接复用已核对长度的副本，不给原流再分出第三条支路。
    const [clientBody, cacheBody] =
      "shared" in object ? ([object.body, object.shared] as const) : object.body.tee();
    warmingBlobs.add(file.sha256);
    pendingCacheBytes += file.size;
    const span = { size: file.size, start: 0 };
    const putJob = Promise.resolve(cacheBody)
      .then((body) =>
        storeBlobSpan(bucket, r2Key, edgeCache, blobCacheKey, span, contentType, body),
      )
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
