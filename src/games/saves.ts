import { exactFields, HttpError, json, readJson } from "../http";
import { bytesToHex } from "../traffic/cache";
import { isMissingGamesTable } from "./records";

const SLOT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_SAVE_JSON_BYTES = 512 * 1024;
const MAX_SLOTS_PER_GAME = 16;
const ALLOWED_PLATFORMS = new Set(["web", "ios", "android", "ipados", "android-tablet", "pc"]);
const SAVE_ENCODER = new TextEncoder();
const SAVE_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const principalHashes = new Map<string, string>();

export async function sha256HexFromBytes(bytes: Uint8Array): Promise<string> {
  const view =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", view);
  return bytesToHex(new Uint8Array(digest));
}

async function savePrincipalHash(principal: string) {
  const cached = principalHashes.get(principal);
  if (cached) return cached;
  const hash = (await sha256HexFromBytes(SAVE_ENCODER.encode(principal))).slice(0, 24);
  if (principalHashes.size >= 256) {
    const oldest = principalHashes.keys().next().value;
    if (oldest !== undefined) principalHashes.delete(oldest);
  }
  principalHashes.set(principal, hash);
  return hash;
}

export async function listGameSaves(
  db: D1Database,
  principal: string,
  gameId: string,
): Promise<Response> {
  try {
    const { results } = await db
      .prepare(
        `SELECT slot, revision, size, sha256, client_platform, updated_at
         FROM game_saves WHERE principal = ? AND game_id = ?
         ORDER BY slot ASC LIMIT 16`,
      )
      .bind(principal, gameId)
      .all<Record<string, unknown>>();
    return json({
      items: results.map((s) => ({
        slot: s.slot,
        revision: s.revision,
        size: s.size,
        sha256: s.sha256,
        clientPlatform: s.client_platform,
        updatedAt: s.updated_at,
      })),
    });
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }
}

export async function getGameSave(
  db: D1Database,
  bucket: R2Bucket,
  principal: string,
  gameId: string,
  slot: string,
  known: string | null,
): Promise<Response> {
  if (!SLOT_RE.test(slot)) throw new HttpError(400, "INVALID_SAVE_SLOT");
  if (known !== null) {
    const match = /^([1-9]\d{0,15}):[0-9a-f]{64}$/.exec(known);
    if (!match || !Number.isSafeInteger(Number(match[1]))) {
      throw new HttpError(400, "INVALID_SAVE_HINT");
    }
  }
  let row: {
    slot: string;
    revision: number;
    size: number;
    sha256: string;
    object_key: string;
    client_platform: string;
    updated_at: number;
  } | null;
  try {
    row = await db
      .prepare(
        `SELECT slot, revision, size, sha256, object_key, client_platform, updated_at
         FROM game_saves WHERE principal = ? AND game_id = ? AND slot = ?`,
      )
      .bind(principal, gameId, slot)
      .first();
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }
  if (!row) {
    return json({ slot, revision: 0, size: 0, sha256: null, clientPlatform: null, data: null });
  }
  // 仅协商当前身份和槽位的进度，不能按 revision 单独命中（删档重建会复用版本号）。
  if (known !== null && known === `${row.revision}:${row.sha256}`) {
    return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  }
  const obj = await bucket.get(row.object_key);
  if (!obj) throw new HttpError(409, "SAVE_OBJECT_MISSING");
  if (obj.size !== row.size || obj.size > MAX_SAVE_JSON_BYTES) {
    await obj.body.cancel();
    throw new Error("SAVE_SIZE_MISMATCH");
  }
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const hash = obj.checksums.sha256;
  const digest = hash ? bytesToHex(new Uint8Array(hash)) : await sha256HexFromBytes(bytes);
  if (digest !== row.sha256) throw new Error("SAVE_CHECKSUM_MISMATCH");
  // R2 输入仍须是单个完整 JSON 值，不能让尾随字段改写外层 revision 等元数据。
  const data = SAVE_DECODER.decode(bytes);
  JSON.parse(data);
  const metadata = JSON.stringify({
    slot: row.slot,
    revision: row.revision,
    size: row.size,
    sha256: row.sha256,
    clientPlatform: row.client_platform,
    updatedAt: row.updated_at,
  });
  return new Response(`${metadata.slice(0, -1)},"data":${data}}`, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function putGameSave(
  request: Request,
  db: D1Database,
  bucket: R2Bucket,
  principal: string,
  gameId: string,
  slot: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (!SLOT_RE.test(slot)) throw new HttpError(400, "INVALID_SAVE_SLOT");
  const rawIdem = request.headers.get("Idempotency-Key");
  if (
    rawIdem !== null &&
    (rawIdem.length < 1 || rawIdem.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(rawIdem))
  ) {
    throw new HttpError(400, "INVALID_IDEMPOTENCY_KEY");
  }

  const body = await readJson(request, MAX_SAVE_JSON_BYTES, "SAVE_PAYLOAD_TOO_LARGE");
  exactFields(body, ["expectedRevision", "clientPlatform", "data"]);
  if (
    typeof body.expectedRevision !== "number" ||
    !Number.isSafeInteger(body.expectedRevision) ||
    body.expectedRevision < 0
  ) {
    throw new HttpError(400, "INVALID_REVISION");
  }
  const platform = typeof body.clientPlatform === "string" ? body.clientPlatform : "web";
  if (!ALLOWED_PLATFORMS.has(platform)) throw new HttpError(400, "INVALID_CLIENT_PLATFORM");
  if (body.data === undefined) throw new HttpError(400, "INVALID_SAVE_DATA");

  interface PrevSaveRow {
    revision: number;
    size: number;
    sha256: string;
    object_key: string;
    client_platform: string;
    updated_at: number;
  }
  // 无行代表游戏不可用；有行但 revision 为 NULL 代表该账号尚未创建此槽。
  let row: PrevSaveRow | { revision: null } | null;
  try {
    row = await db
      .prepare(
        `SELECT s.revision, s.size, s.sha256, s.object_key, s.client_platform, s.updated_at
         FROM games g LEFT JOIN game_saves s
           ON s.principal = ? AND s.game_id = g.id AND s.slot = ?
         WHERE g.id = ? AND g.state = 'active'`,
      )
      .bind(principal, slot, gameId)
      .first<PrevSaveRow | { revision: null }>();
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }
  if (!row) throw new HttpError(404, "NOT_FOUND");
  const prev = row.revision === null ? undefined : row;

  const conflict = (prev?.revision ?? 0) !== body.expectedRevision;
  if (conflict && (!rawIdem || prev?.revision !== body.expectedRevision + 1)) {
    return json({ error: "SAVE_REVISION_CONFLICT", currentRevision: prev?.revision ?? 0 }, 409);
  }

  const serialized = SAVE_ENCODER.encode(JSON.stringify(body.data));
  if (serialized.byteLength < 1 || serialized.byteLength > MAX_SAVE_JSON_BYTES) {
    throw new HttpError(413, "SAVE_PAYLOAD_TOO_LARGE");
  }
  if (conflict && prev) {
    if (
      serialized.byteLength === prev.size &&
      (await sha256HexFromBytes(serialized)) === prev.sha256
    ) {
      return json({
        slot,
        revision: prev.revision,
        size: prev.size,
        sha256: prev.sha256,
        clientPlatform: prev.client_platform,
        updatedAt: prev.updated_at,
      });
    }
    return json({ error: "SAVE_REVISION_CONFLICT", currentRevision: prev?.revision ?? 0 }, 409);
  }
  const [sha256, principalHash] = await Promise.all([
    sha256HexFromBytes(serialized),
    savePrincipalHash(principal),
  ]);
  const nextRevision = body.expectedRevision + 1;
  const objectKey = `game-saves/${principalHash}/${gameId}/${slot}/r${nextRevision}-${crypto.randomUUID()}`;
  const now = Date.now();

  await bucket.put(objectKey, serialized, {
    sha256,
    httpMetadata: { contentType: "application/json" },
  });

  const outcome =
    body.expectedRevision === 0
      ? await db
          .prepare(
            `INSERT INTO game_saves
              (principal, game_id, slot, revision, size, sha256, object_key, client_platform, updated_at)
             SELECT ?, ?, ?, 1, ?, ?, ?, ?, ?
             WHERE (SELECT COUNT(*) FROM game_saves WHERE principal = ? AND game_id = ?) < ?
             ON CONFLICT(principal, game_id, slot) DO NOTHING`,
          )
          .bind(
            principal,
            gameId,
            slot,
            serialized.byteLength,
            sha256,
            objectKey,
            platform,
            now,
            principal,
            gameId,
            MAX_SLOTS_PER_GAME,
          )
          .run()
      : await db
          .prepare(
            `UPDATE game_saves
             SET revision = ?, size = ?, sha256 = ?, object_key = ?, client_platform = ?, updated_at = ?
             WHERE principal = ? AND game_id = ? AND slot = ? AND revision = ?`,
          )
          .bind(
            nextRevision,
            serialized.byteLength,
            sha256,
            objectKey,
            platform,
            now,
            principal,
            gameId,
            slot,
            body.expectedRevision,
          )
          .run();

  if (!outcome.meta.changes) {
    const cleanup = bucket.delete(objectKey).catch(() => {});
    const [latest] = await Promise.all([
      db
        .prepare("SELECT revision FROM game_saves WHERE principal = ? AND game_id = ? AND slot = ?")
        .bind(principal, gameId, slot)
        .first<{ revision: number }>(),
      cleanup,
    ]);
    if (body.expectedRevision === 0 && !latest)
      throw new HttpError(409, "SAVE_SLOT_LIMIT_EXCEEDED");
    return json({ error: "SAVE_REVISION_CONFLICT", currentRevision: latest?.revision ?? 0 }, 409);
  }

  if (prev?.object_key && prev.object_key !== objectKey) {
    const oldDelete = bucket.delete(prev.object_key).catch(() => {});
    if (ctx) ctx.waitUntil(oldDelete);
    else await oldDelete;
  }

  return json({
    slot,
    revision: nextRevision,
    size: serialized.byteLength,
    sha256,
    clientPlatform: platform,
    updatedAt: now,
  });
}

export async function deleteGameSave(
  request: Request,
  db: D1Database,
  bucket: R2Bucket,
  principal: string,
  gameId: string,
  slot: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (!SLOT_RE.test(slot)) throw new HttpError(400, "INVALID_SAVE_SLOT");

  const rawExpected = new URL(request.url).searchParams.get("expectedRevision");
  let expectedRev: number | null = null;
  if (rawExpected !== null) {
    if (!/^[0-9]+$/.test(rawExpected)) throw new HttpError(400, "INVALID_REVISION");
    const parsed = Number(rawExpected);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new HttpError(400, "INVALID_REVISION");
    expectedRev = parsed;
  }

  let prev: { revision: number; object_key: string } | null;
  try {
    prev = await db
      .prepare(
        "SELECT revision, object_key FROM game_saves WHERE principal = ? AND game_id = ? AND slot = ?",
      )
      .bind(principal, gameId, slot)
      .first<{ revision: number; object_key: string }>();
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }

  if (!prev) {
    if (expectedRev !== null) {
      return json({ error: "SAVE_REVISION_CONFLICT", currentRevision: 0 }, 409);
    }
    return json({ slot, deleted: false });
  }
  if (expectedRev !== null && prev.revision !== expectedRev) {
    return json({ error: "SAVE_REVISION_CONFLICT", currentRevision: prev.revision }, 409);
  }

  const del = await db
    .prepare(
      "DELETE FROM game_saves WHERE principal = ? AND game_id = ? AND slot = ? AND revision = ?",
    )
    .bind(principal, gameId, slot, prev.revision)
    .run();
  if (!del.meta.changes) {
    const latest = await db
      .prepare("SELECT revision FROM game_saves WHERE principal = ? AND game_id = ? AND slot = ?")
      .bind(principal, gameId, slot)
      .first<{ revision: number }>();
    return json({ error: "SAVE_REVISION_CONFLICT", currentRevision: latest?.revision ?? 0 }, 409);
  }
  const delObject = bucket.delete(prev.object_key).catch(() => {});
  if (ctx) ctx.waitUntil(delObject);
  else await delObject;
  return json({ slot, deleted: true, deletedRevision: prev.revision });
}
