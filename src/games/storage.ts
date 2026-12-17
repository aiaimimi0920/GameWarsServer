import { HttpError, json } from "../http";
import { defaultEdgeCache, ifNoneMatch, notModified } from "../traffic/cache";
import { inspectMp4DurationMs, MAX_GAME_BLOB_BYTES, safeGamePath } from "./manifest";
import { downloadRange } from "./range";
import { sha256HexFromBytes } from "./saves";

const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_EDGE_CACHED_BLOB_BYTES = 16 * 1024 * 1024;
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
  return inspectMp4DurationMs(totalSize, async (offset, length) => {
    const slice = await bucket.get(key, { range: { offset, length } });
    if (!slice) throw new HttpError(409, "BLOB_STORAGE_MISSING");
    return new Uint8Array(await slice.arrayBuffer());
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
  let deduplicated = false;

  if (hasBlobRecord && existingObj && existingObj.size === declaredFile.size) {
    await request.body?.cancel();
    deduplicated = true;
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

    await db
      .prepare(
        `INSERT INTO game_blobs (sha256, size, content_type, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sha256) DO NOTHING`,
      )
      .bind(sha256, declaredFile.size, declaredFile.content_type, durationMs, Date.now())
      .run();
  }

  const remaining = await db
    .prepare(
      `SELECT COUNT(DISTINCT f.sha256) AS cnt
       FROM game_version_files f
       LEFT JOIN game_blobs b ON b.sha256 = f.sha256
       WHERE f.version_id = ? AND b.sha256 IS NULL`,
    )
    .bind(versionId)
    .first<{ cnt: number }>();

  return json({
    sha256,
    size: declaredFile.size,
    contentType: declaredFile.content_type,
    durationMs,
    deduplicated,
    missingBlobCount: Number(remaining?.cnt ?? 0),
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
  const r2Key = `game-blobs/${file.sha256}`;
  const canUseEdgeBlobCache =
    allowEdgeBlobCache &&
    !range &&
    request.method === "GET" &&
    file.size <= MAX_EDGE_CACHED_BLOB_BYTES;
  const edgeCache = canUseEdgeBlobCache ? defaultEdgeCache() : null;
  const blobCacheKey = edgeCache
    ? new Request(`https://edge-blob.gamewars.internal/${file.sha256}`, { method: "GET" })
    : null;

  if (edgeCache && blobCacheKey) {
    const hit = await edgeCache.match(blobCacheKey);
    if (hit && hit.status === 200 && hit.body) {
      return new Response(hit.body, {
        status: 200,
        headers: {
          ...baseHeaders,
          "Content-Length": String(file.size),
          "X-GameWars-Blob-Cache": "HIT",
        },
      });
    }
  }

  if (request.method === "HEAD") {
    const head = await bucket.head(r2Key);
    if (!head) throw new HttpError(404, "NOT_FOUND");
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, "Content-Length": String(file.size) },
    });
  }
  const object = await bucket.get(r2Key, range ? { range } : undefined);
  if (!object) throw new HttpError(404, "NOT_FOUND");
  if (range) {
    return new Response(object.body, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Length": String(range.length),
        "Content-Range": `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`,
      },
    });
  }
  if (edgeCache && blobCacheKey) {
    const [clientBody, cacheBody] = object.body.tee();
    const putJob = edgeCache
      .put(
        blobCacheKey,
        new Response(cacheBody, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(file.size),
            "Cache-Control": "public, max-age=31536000, immutable",
          },
        }),
      )
      .catch(() => {});
    if (ctx) ctx.waitUntil(putJob);
    else await putJob;
    return new Response(clientBody, {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(file.size),
        "X-GameWars-Blob-Cache": "MISS",
      },
    });
  }
  return new Response(object.body, {
    status: 200,
    headers: { ...baseHeaders, "Content-Length": String(file.size) },
  });
}

export async function streamPublishedGameFile(
  request: Request,
  db: D1Database,
  bucket: R2Bucket,
  pubId: string,
  rawPath: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  const cleanPath = safeGamePath(rawPath);
  const row = await db
    .prepare(
      `SELECT p.state AS pub_state, g.state AS game_state, v.state AS ver_state,
              (v.game_revision = g.revision AND p.version_revision = v.revision) AS current_binding,
              f.sha256, f.size, f.content_type
       FROM game_publications p
       JOIN games g ON g.id = p.game_id
       JOIN game_versions v ON v.id = p.version_id
       LEFT JOIN game_version_files f ON f.version_id = v.id AND f.path = ?
       WHERE p.id = ?`,
    )
    .bind(cleanPath, pubId)
    .first<{
      pub_state: string;
      game_state: string;
      ver_state: string;
      current_binding: number;
      sha256: string | null;
      size: number | null;
      content_type: string | null;
    }>();
  if (!row) throw new HttpError(404, "NOT_FOUND");
  if (
    row.pub_state !== "published" ||
    row.game_state !== "active" ||
    row.ver_state !== "approved" ||
    !row.current_binding
  ) {
    throw new HttpError(410, "PUBLICATION_UNLISTED");
  }
  if (!row.sha256 || row.size === null || !row.content_type) {
    throw new HttpError(404, "GAME_FILE_NOT_FOUND");
  }
  return respondWithGameBlob(
    request,
    bucket,
    { sha256: row.sha256, size: row.size, content_type: row.content_type },
    "public, no-cache",
    true,
    ctx,
  );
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
