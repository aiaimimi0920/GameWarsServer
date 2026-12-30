import { HttpError, json, uuid } from "../http";
import { bytesToHex, defaultEdgeCache, purgePublicPages } from "../traffic/cache";
import { fingerprintOf, type Receipt, sha256Hex, validateIdempotencyKey } from "./mutations";
import { mayReadReview, type ReviewConfig, reviewers } from "./policy";
import { getGameVersionDetail, isMissingGamesTable } from "./records";

export async function createGamePreviewTicket(
  db: D1Database,
  config: ReviewConfig,
  principal: string,
  versionId: string,
): Promise<Response> {
  const isReviewer = mayReadReview(config, principal);
  let row: { id: string; entry_path: string; owner: string } | null;
  try {
    row = await db
      .prepare(
        `SELECT v.id, v.entry_path, g.owner
         FROM game_versions v JOIN games g ON g.id = v.game_id
         WHERE v.id = ? AND g.state = 'active'`,
      )
      .bind(versionId)
      .first<{ id: string; entry_path: string; owner: string }>();
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(404, "NOT_FOUND");
    throw error;
  }
  if (!row || (row.owner !== principal && !isReviewer)) {
    throw new HttpError(404, "NOT_FOUND");
  }
  const ticket = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const ticketSha = await sha256Hex(ticket);
  const now = Date.now();
  const expiresAt = now + 10 * 60_000;
  await db.batch([
    db
      .prepare(
        `DELETE FROM game_preview_tickets
         WHERE ticket_sha256 IN (
           SELECT ticket_sha256 FROM game_preview_tickets
           WHERE expires_at <= ? ORDER BY expires_at LIMIT 200
         )`,
      )
      .bind(now),
    db
      .prepare(
        `INSERT INTO game_preview_tickets (ticket_sha256, version_id, principal, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(ticketSha, versionId, principal, expiresAt, now),
  ]);
  return json(
    {
      versionId,
      ticket,
      expiresAt,
      basePath: `/v1/games/preview/${ticket}`,
      entryUrl: `/v1/games/preview/${ticket}/${row.entry_path}`,
    },
    201,
  );
}

export async function reviewGameVersion(
  db: D1Database,
  config: ReviewConfig,
  principal: string,
  key: string,
  versionId: string,
  input: {
    revision: number;
    decision: "approved" | "rejected";
    reason: string;
    verifiedSliceIds: string[];
  },
): Promise<Response> {
  validateIdempotencyKey(key);
  const allowedReviewers = reviewers(config);
  if (!allowedReviewers.includes(principal)) throw new HttpError(403, "FORBIDDEN");

  const [verBatch, slicesBatch] = await db.batch([
    db
      .prepare(
        `SELECT v.id, v.state, v.revision, v.game_revision, g.owner, g.revision AS current_game_revision
         FROM game_versions v JOIN games g ON g.id = v.game_id
         WHERE v.id = ? AND g.state = 'active'`,
      )
      .bind(versionId),
    db
      .prepare("SELECT slice_id FROM game_version_slices WHERE version_id = ? ORDER BY ordinal ASC")
      .bind(versionId),
  ]);
  const v = (
    verBatch as D1Result<{
      id: string;
      state: string;
      revision: number;
      game_revision: number;
      owner: string;
      current_game_revision: number;
    }>
  ).results[0];
  if (!v) throw new HttpError(404, "NOT_FOUND");
  if (v.owner === principal) throw new HttpError(403, "SELF_REVIEW_FORBIDDEN");
  if (v.game_revision !== v.current_game_revision) {
    throw new HttpError(409, "GAME_BINDING_STALE");
  }

  const slices = slicesBatch as D1Result<{ slice_id: string }>;
  const requiredIds = slices.results.map((s) => s.slice_id);
  const verifiedSet = new Set(input.verifiedSliceIds);
  if ([...verifiedSet].some((id) => !requiredIds.includes(id))) {
    throw new HttpError(400, "UNKNOWN_CLIMAX_SLICE_ID");
  }
  if (
    input.decision === "approved" &&
    (requiredIds.length === 0 || requiredIds.some((id) => !verifiedSet.has(id)))
  ) {
    throw new HttpError(422, "SLICE_VERIFICATION_REQUIRED");
  }

  const normalizedVerified = requiredIds.filter((id) => verifiedSet.has(id));
  const fingerprint = await fingerprintOf("game_version:review", {
    versionId,
    revision: input.revision,
    decision: input.decision,
    reason: input.reason,
    verifiedSliceIds: normalizedVerified,
  });
  const operation = crypto.randomUUID();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const gate = "EXISTS (SELECT 1 FROM mutation_requests WHERE operation_id = ? AND status = 200)";

  const results = await db.batch<Receipt>([
    db
      .prepare(
        `INSERT INTO mutation_requests
          (principal, request_key, fingerprint, operation_id, status, created_at)
         VALUES (?, ?, ?, ?, CASE
           WHEN NOT EXISTS (SELECT 1 FROM game_versions WHERE id = ? AND state = 'pending_review') THEN 409
           WHEN NOT EXISTS (SELECT 1 FROM game_versions WHERE id = ? AND revision = ?) THEN 409
           ELSE 200 END, ?)
         ON CONFLICT(principal, request_key) DO NOTHING`,
      )
      .bind(principal, key, fingerprint, operation, versionId, versionId, input.revision, nowIso),
    db
      .prepare(
        `UPDATE game_versions
         SET state = ?, revision = revision + 1, reviewer = ?, review_decision = ?,
             review_reason = ?, verified_slices_json = ?, reviewed_at = ?, updated_at = ?
         WHERE id = ? AND ${gate}`,
      )
      .bind(
        input.decision,
        principal,
        input.decision,
        input.reason,
        JSON.stringify(normalizedVerified),
        now,
        now,
        versionId,
        operation,
      ),
    db
      .prepare(
        `UPDATE mutation_requests SET response = CASE
          WHEN status = 200 THEN '{"reviewed":true}'
          ELSE '{"error":"REVISION_CONFLICT"}' END
         WHERE operation_id = ?`,
      )
      .bind(operation),
    db
      .prepare(
        `INSERT INTO game_events (operation_id, game_id, version_id, actor, action, revision, created_at)
         SELECT ?, game_id, id, ?, 'version_reviewed', revision, ? FROM game_versions WHERE id = ? AND ${gate}`,
      )
      .bind(operation, principal, now, versionId, operation),
    db
      .prepare(
        "SELECT fingerprint, status, response FROM mutation_requests WHERE principal = ? AND request_key = ?",
      )
      .bind(principal, key),
  ]);
  const receipt = results.at(-1)?.results[0];
  if (!receipt) throw new Error("MISSING_MUTATION_RECEIPT");
  if (receipt.fingerprint !== fingerprint) throw new HttpError(409, "IDEMPOTENCY_CONFLICT");
  if (receipt.status !== 200) return json(JSON.parse(receipt.response), receipt.status);
  return getGameVersionDetail(db, config, versionId, principal);
}

type PublicationReceipt = Receipt & { creatorId: string | null };

// 发布和下架都已校验 principal 是游戏所有者。只在读取成功回执时按唯一 owner 查作者，
// 不修改持久化回执；并发首次发布和幂等重放必须使用事务实际返回的发布 ID。
function publicationReceipt(db: D1Database, principal: string, key: string) {
  const creator = defaultEdgeCache()
    ? "CASE WHEN status = 200 THEN (SELECT id FROM game_creators WHERE owner = mutation_requests.principal) END"
    : "NULL";
  return db
    .prepare(`SELECT fingerprint, status, response, ${creator} AS creatorId
    FROM mutation_requests WHERE principal = ? AND request_key = ?`)
    .bind(principal, key);
}

async function publicationResponse(
  receipt: PublicationReceipt | undefined,
  fingerprint: string,
  origin: string,
) {
  if (!receipt) throw new Error("MISSING_MUTATION_RECEIPT");
  if (receipt.fingerprint !== fingerprint) throw new HttpError(409, "IDEMPOTENCY_CONFLICT");
  const body = JSON.parse(receipt.response);
  if (receipt.status === 200) {
    if (typeof body?.id !== "string" || !uuid.test(body.id))
      throw new Error("INVALID_PUBLICATION_RECEIPT");
    await purgePublicPages(origin, {
      kind: "publication",
      pubId: body.id,
      creatorId: receipt.creatorId,
    });
  }
  return json(body, receipt.status);
}

export async function publishGameVersion(
  db: D1Database,
  principal: string,
  key: string,
  versionId: string,
  expectedRevision: number,
  origin: string,
): Promise<Response> {
  validateIdempotencyKey(key);
  const v = await db
    .prepare(
      `SELECT v.id, v.game_id, v.state, v.revision, v.game_revision,
              g.owner, g.revision AS current_game_revision,
              p.id AS existing_pub_id
       FROM game_versions v
       JOIN games g ON g.id = v.game_id
       LEFT JOIN game_publications p ON p.game_id = g.id
       WHERE v.id = ? AND g.owner = ? AND g.state = 'active'`,
    )
    .bind(versionId, principal)
    .first<{
      id: string;
      game_id: string;
      state: string;
      revision: number;
      game_revision: number;
      owner: string;
      current_game_revision: number;
      existing_pub_id: string | null;
    }>();
  if (!v) throw new HttpError(404, "NOT_FOUND");
  if (v.state !== "approved") throw new HttpError(409, "GAME_VERSION_NOT_APPROVED");
  if (v.game_revision !== v.current_game_revision) throw new HttpError(409, "GAME_BINDING_STALE");

  const fingerprint = await fingerprintOf("game_version:publish", { versionId, expectedRevision });
  const operation = crypto.randomUUID();
  const pubId = v.existing_pub_id ?? crypto.randomUUID();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const gate = "EXISTS (SELECT 1 FROM mutation_requests WHERE operation_id = ? AND status = 200)";

  const results = await db.batch<PublicationReceipt>([
    db
      .prepare(
        `INSERT INTO mutation_requests
          (principal, request_key, fingerprint, operation_id, status, created_at)
         VALUES (?, ?, ?, ?, CASE
           WHEN NOT EXISTS (SELECT 1 FROM game_versions WHERE id = ? AND state = 'approved' AND revision = ?) THEN 409
           ELSE 200 END, ?)
         ON CONFLICT(principal, request_key) DO NOTHING`,
      )
      .bind(principal, key, fingerprint, operation, versionId, expectedRevision, nowIso),
    db
      .prepare(
        `INSERT INTO game_publications
          (id, game_id, version_id, version_revision, state, revision, published_at, updated_at)
         SELECT ?, ?, ?, ?, 'published', 1, ?, ? WHERE ${gate}
         ON CONFLICT(game_id) DO UPDATE SET
           version_id = excluded.version_id,
           version_revision = excluded.version_revision,
           state = 'published',
           revision = game_publications.revision + 1,
           published_at = excluded.published_at,
           updated_at = excluded.updated_at`,
      )
      .bind(pubId, v.game_id, versionId, expectedRevision, now, now, operation),
    db
      .prepare(
        `UPDATE mutation_requests SET response = CASE
          WHEN status = 200 THEN (
            SELECT json_object(
              'id', p.id, 'gameId', p.game_id, 'versionId', p.version_id,
              'state', p.state, 'revision', p.revision, 'publishedAt', p.published_at
            ) FROM game_publications p WHERE p.game_id = ?
          )
          ELSE '{"error":"REVISION_CONFLICT"}' END
         WHERE operation_id = ?`,
      )
      .bind(v.game_id, operation),
    db
      .prepare(
        `INSERT INTO game_events (operation_id, game_id, version_id, actor, action, revision, created_at)
         SELECT ?, game_id, version_id, ?, 'game_published', revision, ?
         FROM game_publications WHERE game_id = ? AND ${gate}`,
      )
      .bind(operation, principal, now, v.game_id, operation),
    publicationReceipt(db, principal, key),
  ]);
  return publicationResponse(results.at(-1)?.results[0], fingerprint, origin);
}

export async function unlistGamePublication(
  db: D1Database,
  principal: string,
  key: string,
  pubId: string,
  expectedRevision: number,
  origin: string,
): Promise<Response> {
  validateIdempotencyKey(key);
  const pub = await db
    .prepare(
      `SELECT p.id, p.game_id, p.version_id
       FROM game_publications p JOIN games g ON g.id = p.game_id
       WHERE p.id = ? AND g.owner = ?`,
    )
    .bind(pubId, principal)
    .first<{ id: string; game_id: string; version_id: string }>();
  if (!pub) throw new HttpError(404, "NOT_FOUND");

  const fingerprint = await fingerprintOf("game_publication:unlist", { pubId, expectedRevision });
  const operation = crypto.randomUUID();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const gate = "EXISTS (SELECT 1 FROM mutation_requests WHERE operation_id = ? AND status = 200)";

  const results = await db.batch<PublicationReceipt>([
    db
      .prepare(
        `INSERT INTO mutation_requests
          (principal, request_key, fingerprint, operation_id, status, created_at)
         VALUES (?, ?, ?, ?, CASE
           WHEN NOT EXISTS (SELECT 1 FROM game_publications WHERE id = ? AND revision = ?) THEN 409
           ELSE 200 END, ?)
         ON CONFLICT(principal, request_key) DO NOTHING`,
      )
      .bind(principal, key, fingerprint, operation, pubId, expectedRevision, nowIso),
    db
      .prepare(
        `UPDATE game_publications SET state = 'unlisted', revision = revision + 1, updated_at = ?
         WHERE id = ? AND ${gate}`,
      )
      .bind(now, pubId, operation),
    db
      .prepare(
        `UPDATE mutation_requests SET response = CASE
          WHEN status = 200 THEN (
            SELECT json_object(
              'id', p.id, 'gameId', p.game_id, 'versionId', p.version_id,
              'state', p.state, 'revision', p.revision, 'updatedAt', p.updated_at
            ) FROM game_publications p WHERE p.id = ?
          )
          ELSE '{"error":"REVISION_CONFLICT"}' END
         WHERE operation_id = ?`,
      )
      .bind(pubId, operation),
    db
      .prepare(
        `INSERT INTO game_events (operation_id, game_id, version_id, actor, action, revision, created_at)
         SELECT ?, game_id, version_id, ?, 'game_unlisted', revision, ?
         FROM game_publications WHERE id = ? AND ${gate}`,
      )
      .bind(operation, principal, now, pubId, operation),
    publicationReceipt(db, principal, key),
  ]);
  return publicationResponse(results.at(-1)?.results[0], fingerprint, origin);
}
