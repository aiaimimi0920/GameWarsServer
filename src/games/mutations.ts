import { HttpError, json } from "../http";
import { bytesToHex } from "../traffic/cache";
import {
  type GameControl,
  type GameOrientation,
  MAX_CLIP_DURATION_MS,
  MIN_CLIP_DURATION_MS,
  type ValidatedGameBundle,
} from "./manifest";
import type { ReviewConfig } from "./policy";
import { getGameUploadReceipt, getGameVersionDetail, isMissingGamesTable } from "./records";

export interface Receipt {
  fingerprint: string;
  status: number;
  response: string;
}

const MUTATION_ENCODER = new TextEncoder();
const FILE_INSERT_CHUNK_SIZE = 24;

export function validateIdempotencyKey(key: string): void {
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
    throw new HttpError(400, "INVALID_IDEMPOTENCY_KEY");
  }
}

export async function sha256Hex(payload: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", MUTATION_ENCODER.encode(payload));
  return bytesToHex(new Uint8Array(digest));
}

export async function fingerprintOf(scope: string, input: unknown): Promise<string> {
  return sha256Hex(JSON.stringify({ scope, input }));
}

export async function createGame(
  db: D1Database,
  principal: string,
  key: string,
  input: {
    slug: string;
    title: string;
    summary: string;
    orientation: GameOrientation;
    controls: GameControl[];
  },
): Promise<Response> {
  validateIdempotencyKey(key);
  const fingerprint = await fingerprintOf("game:create", input);
  const operation = crypto.randomUUID();
  const id = crypto.randomUUID();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const controlsJson = JSON.stringify(input.controls);
  const gate = "EXISTS (SELECT 1 FROM mutation_requests WHERE operation_id = ? AND status = 201)";

  let results: D1Result<Receipt>[];
  try {
    results = await db.batch<Receipt>([
      db
        .prepare(
          `INSERT INTO mutation_requests
          (principal, request_key, fingerprint, operation_id, status, created_at)
         VALUES (?, ?, ?, ?, CASE
           WHEN EXISTS (SELECT 1 FROM games WHERE slug = ?) THEN 409
           ELSE 201 END, ?)
         ON CONFLICT(principal, request_key) DO NOTHING`,
        )
        .bind(principal, key, fingerprint, operation, input.slug, nowIso),
      db
        .prepare(
          `INSERT INTO games
          (id, owner, slug, title, summary, orientation, controls_json, state, revision, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ? WHERE ${gate}`,
        )
        .bind(
          id,
          principal,
          input.slug,
          input.title,
          input.summary,
          input.orientation,
          controlsJson,
          now,
          now,
          operation,
        ),
      db
        .prepare(
          `INSERT INTO game_creators (id, owner)
         SELECT lower(hex(randomblob(16))), ? WHERE ${gate}
         ON CONFLICT(owner) DO NOTHING`,
        )
        .bind(principal, operation),
      db
        .prepare(
          `UPDATE mutation_requests SET response = CASE
          WHEN status = 201 THEN (
            SELECT json_object(
              'id', g.id, 'owner', g.owner, 'slug', g.slug, 'title', g.title,
              'summary', g.summary, 'orientation', g.orientation,
              'controls', json(g.controls_json), 'state', g.state, 'revision', g.revision
            ) FROM games g WHERE g.id = ?
          )
          ELSE '{"error":"GAME_SLUG_TAKEN"}' END
         WHERE operation_id = ?`,
        )
        .bind(id, operation),
      db
        .prepare(
          `INSERT INTO game_events (operation_id, game_id, version_id, actor, action, revision, created_at)
         SELECT ?, id, NULL, ?, 'game_created', revision, ? FROM games WHERE id = ? AND ${gate}`,
        )
        .bind(operation, principal, now, id, operation),
      db
        .prepare(
          "SELECT fingerprint, status, response FROM mutation_requests WHERE principal = ? AND request_key = ?",
        )
        .bind(principal, key),
    ]);
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }
  const receipt = results.at(-1)?.results[0];
  if (!receipt) throw new Error("MISSING_MUTATION_RECEIPT");
  if (receipt.fingerprint !== fingerprint) throw new HttpError(409, "IDEMPOTENCY_CONFLICT");
  return json(JSON.parse(receipt.response), receipt.status);
}

export async function createGameVersion(
  db: D1Database,
  config: ReviewConfig,
  principal: string,
  key: string,
  gameId: string,
  label: string,
  gameRevision: number,
  bundle: ValidatedGameBundle,
  compact: boolean,
): Promise<Response> {
  validateIdempotencyKey(key);
  type OwnerRow = { slug: string } & (Receipt | { fingerprint: null });
  let game: OwnerRow | null;
  try {
    game = await db
      .prepare(
        `SELECT g.slug, r.fingerprint, r.status, r.response FROM games g
         LEFT JOIN mutation_requests r ON r.principal = g.owner AND r.request_key = ?
         WHERE g.id = ? AND g.owner = ? AND g.state = 'active'`,
      )
      .bind(key, gameId, principal)
      .first<OwnerRow>();
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }
  if (!game) throw new HttpError(404, "NOT_FOUND");
  if (bundle.slug !== game.slug) throw new HttpError(422, "GAME_SLUG_MISMATCH");

  const fingerprint = await fingerprintOf("game_version:create", {
    gameId,
    label,
    gameRevision,
    manifest: bundle.manifestJson,
    files: bundle.files,
  });
  const respond = (receipt: Receipt) => {
    if (receipt.fingerprint !== fingerprint) throw new HttpError(409, "IDEMPOTENCY_CONFLICT");
    const parsed = JSON.parse(receipt.response) as { versionId?: string; error?: string };
    if (receipt.status !== 201 || !parsed.versionId) return json(parsed, receipt.status);
    if (compact) return getGameUploadReceipt(db, gameId, parsed.versionId, principal, 201);
    return getGameVersionDetail(db, config, parsed.versionId, principal, 201);
  };
  // 仅复用已提交的回执，仍重查缺块。并发首写都未命中时，仍由下方原子批次裁决。
  if (game.fingerprint !== null) return respond(game);

  const operation = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const gate = "EXISTS (SELECT 1 FROM mutation_requests WHERE operation_id = ? AND status = 201)";

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO mutation_requests
          (principal, request_key, fingerprint, operation_id, status, created_at)
         VALUES (?, ?, ?, ?, CASE
           WHEN NOT EXISTS (SELECT 1 FROM games WHERE id = ? AND owner = ? AND state = 'active') THEN 404
           WHEN NOT EXISTS (SELECT 1 FROM games WHERE id = ? AND revision = ?) THEN 409
           WHEN EXISTS (SELECT 1 FROM game_versions WHERE game_id = ? AND label = ?) THEN 409
           ELSE 201 END, ?)
         ON CONFLICT(principal, request_key) DO NOTHING`,
      )
      .bind(
        principal,
        key,
        fingerprint,
        operation,
        gameId,
        principal,
        gameId,
        gameRevision,
        gameId,
        label,
        nowIso,
      ),
    db
      .prepare(
        `INSERT INTO game_versions
          (id, game_id, label, game_revision, title, summary, orientation, controls_json,
           entry_path, total_bytes, file_count, boot_files_json, overview_clip_json,
           manifest_json, state, revision, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', 1, ?, ? WHERE ${gate}`,
      )
      .bind(
        versionId,
        gameId,
        label,
        gameRevision,
        bundle.title,
        bundle.summary,
        bundle.orientation,
        JSON.stringify(bundle.controls),
        bundle.entry,
        bundle.totalBytes,
        bundle.files.length,
        JSON.stringify(bundle.bootFiles),
        bundle.overviewClip ? JSON.stringify(bundle.overviewClip) : null,
        bundle.manifestJson,
        now,
        now,
        operation,
      ),
  ];

  for (let offset = 0; offset < bundle.files.length; offset += FILE_INSERT_CHUNK_SIZE) {
    const chunk = bundle.files.slice(offset, offset + FILE_INSERT_CHUNK_SIZE);
    const valueTuples = chunk.map(() => "(?, ?, ?, ?)").join(", ");
    const bindArgs: unknown[] = [];
    for (const file of chunk) {
      bindArgs.push(file.path, file.sha256, file.size, file.contentType);
    }
    bindArgs.push(versionId, operation);
    statements.push(
      db
        .prepare(
          `WITH c(path, sha256, size, content_type) AS (VALUES ${valueTuples})
           INSERT INTO game_version_files (version_id, path, sha256, size, content_type)
           SELECT ?, c.path, c.sha256, c.size, c.content_type
           FROM c
           WHERE ${gate}`,
        )
        .bind(...bindArgs),
    );
  }
  for (const [ordinal, slice] of bundle.climaxSlices.entries()) {
    statements.push(
      db
        .prepare(
          `INSERT INTO game_version_slices
            (version_id, ordinal, slice_id, title, loadout_tags_json, clip_path,
             duration_ms, preload_files_json, preload_bytes, preset_path)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${gate}`,
        )
        .bind(
          versionId,
          ordinal,
          slice.id,
          slice.title,
          JSON.stringify(slice.loadoutTags),
          slice.clipPath,
          slice.durationMs,
          JSON.stringify(slice.preloadFiles),
          slice.preloadBytes,
          slice.presetPath,
          operation,
        ),
    );
  }

  statements.push(
    db
      .prepare(
        `UPDATE mutation_requests SET response = CASE
          WHEN status = 201 THEN json_object('versionId', ?)
          WHEN status = 404 THEN '{"error":"NOT_FOUND"}'
          ELSE '{"error":"VERSION_CONFLICT"}' END
         WHERE operation_id = ?`,
      )
      .bind(versionId, operation),
    db
      .prepare(
        `INSERT INTO game_events (operation_id, game_id, version_id, actor, action, revision, created_at)
         SELECT ?, game_id, id, ?, 'version_created', revision, ? FROM game_versions WHERE id = ? AND ${gate}`,
      )
      .bind(operation, principal, now, versionId, operation),
    db
      .prepare(
        "SELECT fingerprint, status, response FROM mutation_requests WHERE principal = ? AND request_key = ?",
      )
      .bind(principal, key),
  );

  const results = await db.batch<Receipt>(statements);
  const receipt = results.at(-1)?.results[0];
  if (!receipt) throw new Error("MISSING_MUTATION_RECEIPT");
  return respond(receipt);
}

export async function submitGameVersion(
  db: D1Database,
  bucket: R2Bucket,
  config: ReviewConfig,
  principal: string,
  key: string,
  gameId: string,
  versionId: string,
  expectedRevision: number,
  compact: boolean,
): Promise<Response> {
  validateIdempotencyKey(key);
  const [verBatch, filesBatch, slicesBatch] = await db.batch([
    db
      .prepare(
        `SELECT v.id, v.state, v.revision, v.overview_clip_json, g.revision AS current_game_revision
         FROM game_versions v
         JOIN games g ON g.id = v.game_id
         WHERE v.id = ? AND v.game_id = ? AND g.owner = ? AND g.state = 'active'`,
      )
      .bind(versionId, gameId, principal),
    db
      .prepare(
        `SELECT f.path, f.sha256, f.size, b.sha256 AS stored_sha, b.size AS stored_size, b.duration_ms
         FROM game_version_files f
         LEFT JOIN game_blobs b ON b.sha256 = f.sha256
         WHERE f.version_id = ?`,
      )
      .bind(versionId),
    db
      .prepare("SELECT clip_path, duration_ms FROM game_version_slices WHERE version_id = ?")
      .bind(versionId),
  ]);
  const v = (
    verBatch as D1Result<{
      id: string;
      state: string;
      revision: number;
      overview_clip_json: string | null;
      current_game_revision: number;
    }>
  ).results[0];
  if (!v) throw new HttpError(404, "NOT_FOUND");

  const files = filesBatch as D1Result<{
    path: string;
    sha256: string;
    size: number;
    stored_sha: string | null;
    stored_size: number | null;
    duration_ms: number | null;
  }>;
  if (!files.results.length) throw new HttpError(409, "EMPTY_VERSION_FILES");
  const sizes = new Map<string, number>();
  for (const f of files.results) {
    if (!f.stored_sha || f.stored_size !== f.size) {
      throw new HttpError(409, "MISSING_GAME_BLOBS");
    }
    sizes.set(f.sha256, f.size);
  }

  const slices = slicesBatch as D1Result<{ clip_path: string; duration_ms: number }>;
  const fileByPath = new Map(files.results.map((f) => [f.path, f]));
  const clipsToCheck = [...slices.results];
  if (v.overview_clip_json) {
    const oc = JSON.parse(v.overview_clip_json) as { clipPath: string; durationMs: number };
    clipsToCheck.push({ clip_path: oc.clipPath, duration_ms: oc.durationMs });
  }
  for (const clip of clipsToCheck) {
    const blob = fileByPath.get(clip.clip_path);
    const actual = blob?.duration_ms ?? 0;
    if (
      actual < MIN_CLIP_DURATION_MS ||
      actual > MAX_CLIP_DURATION_MS ||
      Math.abs(actual - clip.duration_ms) > 1000
    ) {
      throw new HttpError(422, "CLIP_DURATION_MISMATCH");
    }
  }

  const pending = sizes.entries();
  let missingInR2 = false;
  await Promise.all(
    Array.from({ length: Math.min(16, sizes.size) }, async () => {
      while (!missingInR2) {
        const next = pending.next();
        if (next.done) break;
        const [sha256, size] = next.value;
        const obj = await bucket.head(`game-blobs/${sha256}`);
        if (obj?.size !== size) missingInR2 = true;
      }
    }),
  );
  if (missingInR2) throw new HttpError(409, "MISSING_GAME_BLOBS");

  const fingerprint = await fingerprintOf("game_version:submit", { versionId, expectedRevision });
  const operation = crypto.randomUUID();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const gate = "EXISTS (SELECT 1 FROM mutation_requests WHERE operation_id = ? AND status = 200)";

  let results: D1Result<Receipt>[];
  try {
    results = await db.batch<Receipt>([
      db
        .prepare(
          `INSERT INTO mutation_requests
          (principal, request_key, fingerprint, operation_id, status, created_at)
         VALUES (?, ?, ?, ?, CASE
           WHEN NOT EXISTS (SELECT 1 FROM game_versions WHERE id = ? AND state = 'uploading') THEN 409
           WHEN NOT EXISTS (SELECT 1 FROM game_versions WHERE id = ? AND revision = ?) THEN 409
           ELSE 200 END, ?)
         ON CONFLICT(principal, request_key) DO NOTHING`,
        )
        .bind(
          principal,
          key,
          fingerprint,
          operation,
          versionId,
          versionId,
          expectedRevision,
          nowIso,
        ),
      db
        .prepare(
          `UPDATE game_versions SET state = 'pending_review', revision = revision + 1, updated_at = ?
         WHERE id = ? AND ${gate}`,
        )
        .bind(now, versionId, operation),
      db
        .prepare(
          `UPDATE mutation_requests SET response = CASE
          WHEN status = 200 THEN '{"submitted":true}'
          ELSE '{"error":"REVISION_CONFLICT"}' END
         WHERE operation_id = ?`,
        )
        .bind(operation),
      db
        .prepare(
          `INSERT INTO game_events (operation_id, game_id, version_id, actor, action, revision, created_at)
         SELECT ?, game_id, id, ?, 'version_submitted', revision, ? FROM game_versions WHERE id = ? AND ${gate}`,
        )
        .bind(operation, principal, now, versionId, operation),
      db
        .prepare(
          "SELECT fingerprint, status, response FROM mutation_requests WHERE principal = ? AND request_key = ?",
        )
        .bind(principal, key),
    ]);
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }
  const receipt = results.at(-1)?.results[0];
  if (!receipt) throw new Error("MISSING_MUTATION_RECEIPT");
  if (receipt.fingerprint !== fingerprint) throw new HttpError(409, "IDEMPOTENCY_CONFLICT");
  if (receipt.status !== 200) return json(JSON.parse(receipt.response), receipt.status);
  if (compact) return getGameUploadReceipt(db, gameId, versionId, principal, 200);
  return getGameVersionDetail(db, config, versionId, principal);
}
