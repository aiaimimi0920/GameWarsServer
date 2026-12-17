import { exactFields, HttpError, json } from "../http";
import { bytesToHex } from "../traffic/cache";
import { isMissingGamesTable } from "./records";

const SLOT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_SAVE_JSON_BYTES = 512 * 1024;
const MAX_SLOTS_PER_GAME = 16;
const ALLOWED_PLATFORMS = new Set(["web", "ios", "android", "ipados", "android-tablet", "pc"]);
const SAVE_ENCODER = new TextEncoder();
const SAVE_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export async function sha256HexFromBytes(bytes: Uint8Array): Promise<string> {
  const view =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", view);
  return bytesToHex(new Uint8Array(digest));
}

async function readBoundedSaveBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    throw new HttpError(415, "JSON_REQUIRED");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "INVALID_JSON");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SAVE_JSON_BYTES) {
        await reader.cancel();
        throw new HttpError(413, "SAVE_PAYLOAD_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const parsed: unknown = JSON.parse(SAVE_DECODER.decode(merged));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "INVALID_JSON");
  }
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
): Promise<Response> {
  if (!SLOT_RE.test(slot)) throw new HttpError(400, "INVALID_SAVE_SLOT");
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
  const obj = await bucket.get(row.object_key);
  if (!obj) throw new HttpError(409, "SAVE_OBJECT_MISSING");
  const data: unknown = JSON.parse(await obj.text());
  return json({
    slot: row.slot,
    revision: row.revision,
    size: row.size,
    sha256: row.sha256,
    clientPlatform: row.client_platform,
    updatedAt: row.updated_at,
    data,
  });
}

export async function putGameSave(
  request: Request,
  db: D1Database,
  bucket: R2Bucket,
  principal: string,
  gameId: string,
  slot: string,
): Promise<Response> {
  if (!SLOT_RE.test(slot)) throw new HttpError(400, "INVALID_SAVE_SLOT");
  const rawIdem = request.headers.get("Idempotency-Key");
  if (
    rawIdem !== null &&
    (rawIdem.length < 1 || rawIdem.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(rawIdem))
  ) {
    throw new HttpError(400, "INVALID_IDEMPOTENCY_KEY");
  }

  interface PrevSaveRow {
    revision: number;
    size: number;
    sha256: string;
    object_key: string;
    client_platform: string;
    updated_at: number;
  }
  let game: { id: string } | undefined;
  let prev: PrevSaveRow | undefined;
  try {
    const [gameBatch, prevBatch] = await db.batch([
      db.prepare("SELECT id FROM games WHERE id = ? AND state = 'active'").bind(gameId),
      db
        .prepare(
          "SELECT revision, size, sha256, object_key, client_platform, updated_at FROM game_saves WHERE principal = ? AND game_id = ? AND slot = ?",
        )
        .bind(principal, gameId, slot),
    ]);
    game = (gameBatch as D1Result<{ id: string }>).results[0];
    prev = (prevBatch as D1Result<PrevSaveRow>).results[0];
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }
  if (!game) throw new HttpError(404, "NOT_FOUND");

  const body = await readBoundedSaveBody(request);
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

  const serialized = SAVE_ENCODER.encode(JSON.stringify(body.data));
  if (serialized.byteLength < 1 || serialized.byteLength > MAX_SAVE_JSON_BYTES) {
    throw new HttpError(413, "SAVE_PAYLOAD_TOO_LARGE");
  }
  if ((prev?.revision ?? 0) !== body.expectedRevision) {
    if (rawIdem && prev && prev.revision === body.expectedRevision + 1) {
      const retrySha = await sha256HexFromBytes(serialized);
      if (retrySha === prev.sha256) {
        return json({
          slot,
          revision: prev.revision,
          size: prev.size,
          sha256: prev.sha256,
          clientPlatform: prev.client_platform,
          updatedAt: prev.updated_at,
        });
      }
    }
    return json({ error: "SAVE_REVISION_CONFLICT", currentRevision: prev?.revision ?? 0 }, 409);
  }
  const [sha256, principalFullHash] = await Promise.all([
    sha256HexFromBytes(serialized),
    sha256HexFromBytes(SAVE_ENCODER.encode(principal)),
  ]);
  const principalHash = principalFullHash.slice(0, 24);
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
    await bucket.delete(objectKey).catch(() => {});
    const latest = await db
      .prepare("SELECT revision FROM game_saves WHERE principal = ? AND game_id = ? AND slot = ?")
      .bind(principal, gameId, slot)
      .first<{ revision: number }>();
    if (body.expectedRevision === 0 && !latest)
      throw new HttpError(409, "SAVE_SLOT_LIMIT_EXCEEDED");
    return json({ error: "SAVE_REVISION_CONFLICT", currentRevision: latest?.revision ?? 0 }, 409);
  }

  if (prev?.object_key && prev.object_key !== objectKey) {
    await bucket.delete(prev.object_key).catch(() => {});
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
  await bucket.delete(prev.object_key).catch(() => {});
  return json({ slot, deleted: true, deletedRevision: prev.revision });
}
