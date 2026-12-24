import { HttpError, json, uuid } from "../http";
import {
  FEED_FILES_SQL,
  isNativeFirstPage,
  type ManifestSnapshot,
  manifestFields,
  manifestQuery,
  rememberManifests,
} from "./feed-manifests";
import { mayReadReview, type ReviewConfig, reviewers } from "./policy";

const verifiedGameSchemaDbs = new WeakSet<D1Database>();

export async function hasGamesSchema(db: D1Database): Promise<boolean> {
  if (verifiedGameSchemaDbs.has(db)) return true;
  const row = await db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'games'")
    .first<{ ok: number }>();
  if (row?.ok === 1) {
    verifiedGameSchemaDbs.add(db);
    return true;
  }
  return false;
}

export function isMissingGamesTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*game(?:s|_)/i.test(message);
}

interface FeedRow {
  publication_id: string;
  game_id: string;
  version_id: string;
  slug: string;
  label: string;
  title: string;
  summary: string;
  orientation: string;
  controls_json: string;
  entry_path: string;
  total_bytes: number;
  file_count: number;
  boot_files_json: string;
  overview_clip_json: string | null;
  slices_json: string;
  files_json?: string | null;
  published_at: number;
}

function mapFeedRow(row: FeedRow, snapshot?: ManifestSnapshot) {
  const pubId = row.publication_id;
  const basePlay = `/v1/games/play/${pubId}`;
  const overview = row.overview_clip_json ? JSON.parse(row.overview_clip_json) : null;
  const slices = (JSON.parse(row.slices_json) as Array<Record<string, unknown>>).map(
    (s): Record<string, unknown> => ({
      ...s,
      clipUrl: `${basePlay}/${String(s.clipPath)}`,
      presetUrl: `${basePlay}/${String(s.presetPath)}`,
    }),
  );
  return {
    publicationId: pubId,
    gameId: row.game_id,
    versionId: row.version_id,
    slug: row.slug,
    label: row.label,
    title: row.title,
    summary: row.summary,
    orientation: row.orientation,
    controls: JSON.parse(row.controls_json),
    entryPath: row.entry_path,
    entryUrl: `${basePlay}/${row.entry_path}`,
    totalBytes: row.total_bytes,
    fileCount: row.file_count,
    bootFiles: JSON.parse(row.boot_files_json),
    overviewClip: overview
      ? { ...overview, clipUrl: `${basePlay}/${String(overview.clipPath)}` }
      : null,
    climaxSlices: slices,
    defaultSliceId: String(slices[0]?.id ?? ""),
    ...manifestFields(row, snapshot),
    publishedAt: row.published_at,
  };
}

function slicesSql(version: "v.id" | "page.version_id") {
  return `COALESCE((
  SELECT json_group_array(json_object(
    'id', s.slice_id,
    'title', s.title,
    'loadoutTags', json(s.loadout_tags_json),
    'clipPath', s.clip_path,
    'durationMs', s.duration_ms,
    'preloadFiles', json(s.preload_files_json),
    'preloadBytes', s.preload_bytes,
    'presetPath', s.preset_path
  ))
  FROM (
    SELECT * FROM game_version_slices
    WHERE version_id = ${version}
    ORDER BY ordinal ASC
  ) s
), '[]')`;
}

const FEED_METADATA = `p.id AS publication_id, g.id AS game_id, v.id AS version_id, g.slug,
  v.label, v.title, v.summary, v.orientation, v.controls_json, v.entry_path,
  v.total_bytes, v.file_count, v.boot_files_json, v.overview_clip_json, p.published_at`;
const PAGE_COLUMNS = `page.*, ${slicesSql("page.version_id")} AS slices_json`;

export function cardsRequested(url: URL) {
  const view = url.searchParams.get("view");
  if (view !== null && view !== "cards") throw new HttpError(400, "INVALID_QUERY");
  return view === "cards";
}

// sourceSql 只由内部固定的 FROM/WHERE 片段组成，所有请求参数通过 bind 传入。
export async function readFeedPage(
  db: D1Database,
  sourceSql: string,
  args: unknown[],
  limit: number,
  cards: boolean,
  reuseManifests = false,
) {
  const ordered = `${sourceSql} ORDER BY p.id ASC LIMIT ?`;
  // 卡片没有重型文件聚合，保留索引顺序的流式 limit + 1 查询，不物化临时页。
  if (cards) {
    const { results } = await db
      .prepare(`SELECT ${FEED_METADATA}, ${slicesSql("v.id")} AS slices_json ${ordered}`)
      .bind(...args, limit + 1)
      .all<FeedRow>();
    const hasNext = results.length > limit;
    return feedPage(hasNext ? results.slice(0, limit) : results, hasNext);
  }
  // 原生清单每款最多 512 个文件。只计数有界候选，不为探针行展开文件或切片。
  const files = manifestQuery(reuseManifests ? db : undefined);
  const { results } = await db
    .prepare(
      `WITH candidates AS MATERIALIZED (SELECT ${FEED_METADATA} ${ordered}), page AS (
        SELECT * FROM candidates ORDER BY publication_id LIMIT ?
      )
      SELECT ${PAGE_COLUMNS}, ${files.sql} AS files_json, (SELECT COUNT(*) FROM candidates) AS page_size
      FROM page ORDER BY page.publication_id`,
    )
    .bind(...args, limit + 1, limit, ...files.args)
    .all<FeedRow & { page_size: number }>();
  const page = feedPage(results, (results[0]?.page_size ?? 0) > limit, files.snapshot);
  if (reuseManifests) rememberManifests(db, page.items, files.snapshot);
  return page;
}

function feedPage(results: FeedRow[], hasNext: boolean, snapshot?: ManifestSnapshot) {
  return {
    items: results.map((row) => mapFeedRow(row, snapshot)),
    nextAfter: hasNext ? (results.at(-1)?.publication_id ?? null) : null,
  };
}

export async function listGameFeed(db: D1Database, url: URL) {
  const allowed = new Set(["limit", "after", "orientation", "q", "view"]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) {
      throw new HttpError(400, "INVALID_QUERY");
    }
  }
  const cards = cardsRequested(url);
  const rawLimit = url.searchParams.get("limit") ?? "10";
  if (!/^[1-9][0-9]?$/.test(rawLimit) || Number(rawLimit) > 30) {
    throw new HttpError(400, "INVALID_PAGE");
  }
  const limit = Number(rawLimit);
  const after = url.searchParams.get("after") ?? "";
  if (after && !uuid.test(after)) throw new HttpError(400, "INVALID_PAGE");
  const orientation = url.searchParams.get("orientation") ?? "";
  if (orientation && !["portrait", "landscape", "adaptive"].includes(orientation)) {
    throw new HttpError(400, "INVALID_GAME_ORIENTATION");
  }
  const q = (url.searchParams.get("q") ?? "").trim();
  if (q.length > 100) throw new HttpError(400, "INVALID_QUERY");

  const conditions = [
    "p.state = 'published'",
    "g.state = 'active'",
    "v.state = 'approved'",
    "v.game_revision = g.revision",
    "p.version_revision = v.revision",
  ];
  const args: unknown[] = [];
  if (after) {
    conditions.push("p.id > ?");
    args.push(after);
  }
  if (orientation) {
    conditions.push("v.orientation = ?");
    args.push(orientation);
  }
  if (q) {
    const escaped = q.replace(/[\\%_]/g, "\\$&");
    conditions.push("(v.title LIKE ? ESCAPE '\\' OR v.summary LIKE ? ESCAPE '\\')");
    args.push(`%${escaped}%`, `%${escaped}%`);
  }
  try {
    return await readFeedPage(
      db,
      `FROM game_publications p
         JOIN games g ON g.id = p.game_id
         JOIN game_versions v ON v.id = p.version_id
         WHERE ${conditions.join(" AND ")}`,
      args,
      limit,
      cards,
      isNativeFirstPage(url),
    );
  } catch (error) {
    if (isMissingGamesTable(error)) return { items: [], nextAfter: null };
    throw error;
  }
}

export async function getPublicGameFeedItem(db: D1Database, pubId: string) {
  try {
    const row = await db
      .prepare(
        `SELECT ${PAGE_COLUMNS}, ${FEED_FILES_SQL} AS files_json FROM (SELECT ${FEED_METADATA}
         FROM game_publications p
         JOIN games g ON g.id = p.game_id
         JOIN game_versions v ON v.id = p.version_id
         WHERE p.id = ? AND p.state = 'published' AND g.state = 'active'
           AND v.state = 'approved' AND v.game_revision = g.revision
           AND p.version_revision = v.revision) page`,
      )
      .bind(pubId)
      .first<FeedRow>();
    if (!row) throw new HttpError(404, "NOT_FOUND");
    return mapFeedRow(row);
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(404, "NOT_FOUND");
    throw error;
  }
}

export async function listMyGames(db: D1Database, principal: string): Promise<Response> {
  let results: Array<Record<string, unknown>>;
  try {
    ({ results } = await db
      .prepare(
        `SELECT g.id, g.owner, g.slug, g.title, g.summary, g.orientation, g.controls_json,
                g.state, g.revision, g.created_at, g.updated_at,
                p.id AS publication_id, p.state AS publication_state,
                p.revision AS publication_revision, p.version_id AS published_version_id
         FROM games g
         LEFT JOIN game_publications p ON p.game_id = g.id
         WHERE g.owner = ? AND g.state = 'active'
         ORDER BY g.created_at DESC, g.id ASC
         LIMIT 50`,
      )
      .bind(principal)
      .all<Record<string, unknown>>());
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }
  return json({
    items: results.map((r) => ({
      id: r.id,
      owner: r.owner,
      slug: r.slug,
      title: r.title,
      summary: r.summary,
      orientation: r.orientation,
      controls: JSON.parse(String(r.controls_json)),
      state: r.state,
      revision: r.revision,
      publication: r.publication_id
        ? {
            id: r.publication_id,
            state: r.publication_state,
            revision: r.publication_revision,
            versionId: r.published_version_id,
          }
        : null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
  });
}

export async function listOwnerGameVersions(
  db: D1Database,
  gameId: string,
  principal: string,
): Promise<Response> {
  let game: { id: string; revision: number } | undefined;
  let results: Array<Record<string, unknown>>;
  try {
    const [gameBatch, verBatch] = await db.batch([
      db
        .prepare("SELECT id, revision FROM games WHERE id = ? AND owner = ? AND state = 'active'")
        .bind(gameId, principal),
      db
        .prepare(
          `SELECT v.id, v.label, v.game_revision, v.title, v.orientation, v.total_bytes,
                  v.file_count, v.state, v.revision, v.review_decision, v.review_reason,
                  v.verified_slices_json, v.created_at, v.updated_at,
                  (SELECT COUNT(*) FROM game_version_files f
                   LEFT JOIN game_blobs b ON b.sha256 = f.sha256
                   WHERE f.version_id = v.id AND b.sha256 IS NULL) AS missing_blobs,
                  p.id AS publication_id, p.state AS publication_state, p.revision AS publication_revision
           FROM game_versions v
           LEFT JOIN game_publications p ON p.game_id = v.game_id AND p.version_id = v.id
           WHERE v.game_id = ?
           ORDER BY v.created_at DESC, v.id ASC
           LIMIT 50`,
        )
        .bind(gameId),
    ]);
    game = (gameBatch as D1Result<{ id: string; revision: number }>).results[0];
    results = (verBatch as D1Result<Record<string, unknown>>).results;
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(503, "SERVICE_UNAVAILABLE");
    throw error;
  }
  if (!game) throw new HttpError(404, "NOT_FOUND");

  return json({
    items: results.map((v) => ({
      id: v.id,
      gameId,
      label: v.label,
      title: v.title,
      orientation: v.orientation,
      totalBytes: v.total_bytes,
      fileCount: v.file_count,
      state: v.state,
      revision: v.revision,
      bindingCurrent: v.game_revision === game.revision,
      missingBlobCount: Number(v.missing_blobs ?? 0),
      reviewDecision: v.review_decision,
      reviewReason: v.review_reason,
      verifiedSliceIds: v.verified_slices_json ? JSON.parse(String(v.verified_slices_json)) : [],
      publication: v.publication_id
        ? {
            id: v.publication_id,
            state: v.publication_state,
            revision: v.publication_revision,
          }
        : null,
      createdAt: v.created_at,
      updatedAt: v.updated_at,
    })),
  });
}

export async function listPendingGameReviews(
  db: D1Database,
  config: ReviewConfig,
  principal: string,
): Promise<Response> {
  reviewers(config);
  let results: Array<Record<string, unknown>>;
  try {
    ({ results } = await db
      .prepare(
        `SELECT v.id, v.game_id, g.slug, g.owner, v.label, v.title, v.summary,
                v.orientation, v.total_bytes, v.file_count, v.revision, v.created_at,
                (SELECT COUNT(*) FROM game_version_slices s WHERE s.version_id = v.id) AS slice_count
         FROM game_versions v
         JOIN games g ON g.id = v.game_id
         WHERE v.state = 'pending_review' AND g.state = 'active'
           AND v.game_revision = g.revision AND g.owner != ?
         ORDER BY v.id ASC
         LIMIT 30`,
      )
      .bind(principal)
      .all<Record<string, unknown>>());
  } catch (error) {
    if (isMissingGamesTable(error)) return json({ items: [] });
    throw error;
  }
  return json({
    items: results.map((r) => ({
      id: r.id,
      gameId: r.game_id,
      slug: r.slug,
      owner: r.owner,
      label: r.label,
      title: r.title,
      summary: r.summary,
      orientation: r.orientation,
      totalBytes: r.total_bytes,
      fileCount: r.file_count,
      sliceCount: r.slice_count,
      revision: r.revision,
      createdAt: r.created_at,
    })),
  });
}

export async function getGameVersionDetail(
  db: D1Database,
  config: ReviewConfig,
  versionId: string,
  principal: string,
): Promise<Response> {
  const isReviewer = mayReadReview(config, principal);
  let row: Record<string, unknown> | undefined;
  let missingRows: Array<{
    sha256: string;
    size: number;
    content_type: string;
    sample_path: string;
  }>;
  try {
    const [detailBatch, missingBatch] = await db.batch([
      db
        .prepare(
          `SELECT v.*, g.owner, g.slug, g.revision AS current_game_revision, g.state AS game_state,
                  ${slicesSql("v.id")} AS slices_json,
                  p.id AS publication_id, p.state AS publication_state, p.revision AS publication_revision
           FROM game_versions v
           JOIN games g ON g.id = v.game_id
           LEFT JOIN game_publications p ON p.game_id = g.id AND p.version_id = v.id
           WHERE v.id = ? AND g.state = 'active'`,
        )
        .bind(versionId),
      db
        .prepare(
          `SELECT f.sha256, MAX(f.size) AS size, MAX(f.content_type) AS content_type, MIN(f.path) AS sample_path
           FROM game_version_files f
           LEFT JOIN game_blobs b ON b.sha256 = f.sha256
           WHERE f.version_id = ? AND b.sha256 IS NULL
           GROUP BY f.sha256`,
        )
        .bind(versionId),
    ]);
    row = (detailBatch as D1Result<Record<string, unknown>>).results[0];
    missingRows = (
      missingBatch as D1Result<{
        sha256: string;
        size: number;
        content_type: string;
        sample_path: string;
      }>
    ).results;
  } catch (error) {
    if (isMissingGamesTable(error)) throw new HttpError(404, "NOT_FOUND");
    throw error;
  }
  if (!row || (row.owner !== principal && !isReviewer)) {
    throw new HttpError(404, "NOT_FOUND");
  }
  const missing = { results: missingRows };

  return json({
    id: row.id,
    gameId: row.game_id,
    slug: row.slug,
    owner: row.owner,
    label: row.label,
    title: row.title,
    summary: row.summary,
    orientation: row.orientation,
    controls: JSON.parse(String(row.controls_json)),
    entryPath: row.entry_path,
    totalBytes: row.total_bytes,
    fileCount: row.file_count,
    bootFiles: JSON.parse(String(row.boot_files_json)),
    overviewClip: row.overview_clip_json ? JSON.parse(String(row.overview_clip_json)) : null,
    climaxSlices: JSON.parse(String(row.slices_json)),
    state: row.state,
    revision: row.revision,
    bindingCurrent: row.game_revision === row.current_game_revision,
    reviewDecision: row.review_decision,
    reviewReason: row.review_reason,
    reviewer: row.reviewer,
    verifiedSliceIds: row.verified_slices_json ? JSON.parse(String(row.verified_slices_json)) : [],
    missingBlobs: missing.results.map((b) => ({
      sha256: b.sha256,
      size: b.size,
      contentType: b.content_type,
      samplePath: b.sample_path,
    })),
    publication: row.publication_id
      ? {
          id: row.publication_id,
          state: row.publication_state,
          revision: row.publication_revision,
        }
      : null,
  });
}
