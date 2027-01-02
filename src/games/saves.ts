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
  acceptDelta: boolean,
  revisionOnly: boolean,
): Promise<Response> {
  if (!SLOT_RE.test(slot)) throw new HttpError(400, "INVALID_SAVE_SLOT");
  // 首次盲写只需要当前槽的 CAS 基线。读档和摘要协商仍走完整校验路径。
  if (revisionOnly) {
    if (known !== null || acceptDelta) throw new HttpError(400, "INVALID_SAVE_HINT");
    try {
      const row = await db
        .prepare("SELECT revision FROM game_saves WHERE principal = ? AND game_id = ? AND slot = ?")
        .bind(principal, gameId, slot)
        .first<{ revision: number }>();
      return json({ slot, revision: row?.revision ?? 0 });
    } catch (error) {
      if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
      throw error;
    }
  }
  let knownRevision = 0;
  let knownDigest: string | undefined;
  if (known !== null) {
    const match = /^([1-9]\d{0,15}):([0-9a-f]{64})$/.exec(known);
    if (!match || !Number.isSafeInteger(Number(match[1]))) {
      throw new HttpError(400, "INVALID_SAVE_HINT");
    }
    knownRevision = Number(match[1]);
    knownDigest = match[2];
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
  const sameContent = knownDigest !== undefined && knownDigest === row.sha256;
  if (sameContent && knownRevision === row.revision) {
    return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  }
  // 跨设备续存只推进版本。和 204 一样，仅确认 D1 基线，客户端须校验本地正文再复用。
  if (acceptDelta && sameContent && row.revision > knownRevision) {
    const response = json({
      slot: row.slot,
      revision: row.revision,
      size: row.size,
      sha256: row.sha256,
      clientPlatform: row.client_platform,
    });
    response.headers.set("X-GameWars-Save-Delta", "1");
    response.headers.set("Cache-Control", "private, no-store");
    return response;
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

function saveAck(body: Record<string, unknown>) {
  const response = json(body);
  response.headers.set("X-GameWars-Save-Reuse", "1");
  return response;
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
  const reuse = body.reuseSha256;
  if (reuse !== undefined && (typeof reuse !== "string" || !/^[0-9a-f]{64}$/.test(reuse))) {
    throw new HttpError(400, "INVALID_SAVE_HINT");
  }
  exactFields(body, [
    "expectedRevision",
    "clientPlatform",
    reuse === undefined ? "data" : "reuseSha256",
  ]);
  if (
    typeof body.expectedRevision !== "number" ||
    !Number.isSafeInteger(body.expectedRevision) ||
    body.expectedRevision < 0
  ) {
    throw new HttpError(400, "INVALID_REVISION");
  }
  const platform = typeof body.clientPlatform === "string" ? body.clientPlatform : "web";
  if (!ALLOWED_PLATFORMS.has(platform)) throw new HttpError(400, "INVALID_CLIENT_PLATFORM");
  if (reuse !== undefined && !body.expectedRevision) throw new HttpError(400, "INVALID_SAVE_HINT");
  if (reuse === undefined && body.data === undefined) throw new HttpError(400, "INVALID_SAVE_DATA");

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

  // 摘要只能引用同一身份、游戏、槽位当前的内容，不能指定对象键或绕开完整 PUT 的大小上限。
  const payload =
    reuse === undefined
      ? { serialized: SAVE_ENCODER.encode(JSON.stringify(body.data)) }
      : { reuse };
  const { serialized } = payload;
  const size = serialized?.byteLength ?? prev?.size ?? 0;
  if (reuse !== undefined && prev && !conflict) {
    if (reuse !== prev.sha256) throw new HttpError(409, "SAVE_DATA_REQUIRED");
    // 平台白名单和版本号均只含 ASCII，扣除 null 占位符即为完整正文的包装字节数。
    const envelope = JSON.stringify({
      expectedRevision: body.expectedRevision,
      clientPlatform: platform,
      data: null,
    });
    if (size + envelope.length - 4 > MAX_SAVE_JSON_BYTES)
      throw new HttpError(413, "SAVE_PAYLOAD_TOO_LARGE");
  }
  if (size < 1 || size > MAX_SAVE_JSON_BYTES) {
    throw new HttpError(413, "SAVE_PAYLOAD_TOO_LARGE");
  }
  if (conflict && prev) {
    if (
      size === prev.size &&
      (serialized ? await sha256HexFromBytes(serialized) : reuse) === prev.sha256
    ) {
      return saveAck({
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
  const [sha256, principalHash] =
    payload.serialized !== undefined
      ? await Promise.all([sha256HexFromBytes(payload.serialized), savePrincipalHash(principal)])
      : [payload.reuse, undefined];
  const nextRevision = body.expectedRevision + 1;
  // 只复用当前槽已提交且 R2 能独立确认的对象。缺失、旧对象无校验和或内容损坏都需重写。
  let reusableKey: string | undefined;
  if (prev && prev.size === size && prev.sha256 === sha256) {
    const head = await bucket.head(prev.object_key);
    const digest = head?.checksums.sha256;
    if (head?.size === prev.size && digest && bytesToHex(new Uint8Array(digest)) === sha256) {
      reusableKey = prev.object_key;
    }
  }
  let objectKey = reusableKey;
  const now = Date.now();

  if (!objectKey) {
    if (!serialized) throw new HttpError(409, "SAVE_DATA_REQUIRED");
    objectKey = `game-saves/${principalHash}/${gameId}/${slot}/r${nextRevision}-${crypto.randomUUID()}`;
    await bucket.put(objectKey, serialized, {
      sha256,
      httpMetadata: { contentType: "application/json" },
    });
  }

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
            size,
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
             WHERE principal = ? AND game_id = ? AND slot = ? AND revision = ? AND object_key = ?`,
          )
          .bind(
            nextRevision,
            size,
            sha256,
            objectKey,
            platform,
            now,
            principal,
            gameId,
            slot,
            body.expectedRevision,
            prev?.object_key ?? null,
          )
          .run();

  if (!outcome.meta.changes) {
    // CAS 失配只回收本次新建的对象，不能删除其他请求仍在使用的旧键。
    const cleanup = reusableKey ? undefined : bucket.delete(objectKey).catch(() => {});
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

  return saveAck({
    slot,
    revision: nextRevision,
    size,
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

  // 只清理由这条原子删除实际移除的对象；同一槽位删后重建可能复用 revision。
  let removed: { revision: number; object_key: string } | null;
  try {
    removed = await db
      .prepare(
        `DELETE FROM game_saves WHERE principal = ?1 AND game_id = ?2 AND slot = ?3
         AND (?4 IS NULL OR revision = ?4) RETURNING revision, object_key`,
      )
      .bind(principal, gameId, slot, expectedRev)
      .first<{ revision: number; object_key: string }>();
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }

  if (!removed) {
    if (expectedRev === null) return json({ slot, deleted: false });
    const latest = await db
      .prepare("SELECT revision FROM game_saves WHERE principal = ? AND game_id = ? AND slot = ?")
      .bind(principal, gameId, slot)
      .first<{ revision: number }>();
    return json({ error: "SAVE_REVISION_CONFLICT", currentRevision: latest?.revision ?? 0 }, 409);
  }
  const delObject = bucket.delete(removed.object_key).catch(() => {});
  if (ctx) ctx.waitUntil(delObject);
  else await delObject;
  return json({ slot, deleted: true, deletedRevision: removed.revision });
}
