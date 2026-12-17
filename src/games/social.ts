import { HttpError } from "../http";

export type GameSocialKind = "like" | "bookmark" | "follow";

export const isCreatorId = (id: string) => /^[0-9a-f]{32}$/.test(id);
export const isSocialKind = (kind: string): kind is GameSocialKind =>
  kind === "like" || kind === "bookmark" || kind === "follow";

const published = `p.state = 'published' AND g.state = 'active' AND v.state = 'approved'
  AND v.game_revision = g.revision AND p.version_revision = v.revision`;
const works = `FROM game_publications p
  JOIN games g ON g.id = p.game_id
  JOIN game_versions v ON v.id = p.version_id
  JOIN game_creators c ON c.owner = g.owner`;

interface Creator {
  id: string;
  displayName: string;
  bio: string;
}

interface SocialRow {
  gameId: string;
  creatorId: string;
  displayName: string;
  bio: string;
  likeCount: number;
  bookmarkCount: number;
  followerCount: number;
  liked: number;
  bookmarked: number;
  following: number;
}

export async function gameSocial(db: D1Database, publicationId: string, principal: string | null) {
  const row =
    principal === null
      ? await db
          .prepare(
            `SELECT g.id AS gameId, c.id AS creatorId, c.display_name AS displayName, c.bio,
              (SELECT COUNT(*) FROM game_reactions WHERE game_id = g.id AND kind = 'like') AS likeCount,
              (SELECT COUNT(*) FROM game_reactions WHERE game_id = g.id AND kind = 'bookmark') AS bookmarkCount,
              (SELECT COUNT(*) FROM game_creator_follows WHERE creator_id = c.id) AS followerCount,
              0 AS liked, 0 AS bookmarked, 0 AS following
             ${works} WHERE p.id = ?1 AND ${published}`,
          )
          .bind(publicationId)
          .first<SocialRow>()
      : await db
          .prepare(
            `SELECT g.id AS gameId, c.id AS creatorId, c.display_name AS displayName, c.bio,
              (SELECT COUNT(*) FROM game_reactions WHERE game_id = g.id AND kind = 'like') AS likeCount,
              (SELECT COUNT(*) FROM game_reactions WHERE game_id = g.id AND kind = 'bookmark') AS bookmarkCount,
              (SELECT COUNT(*) FROM game_creator_follows WHERE creator_id = c.id) AS followerCount,
              EXISTS(SELECT 1 FROM game_reactions WHERE game_id = g.id AND kind = 'like' AND principal = ?1) AS liked,
              EXISTS(SELECT 1 FROM game_reactions WHERE game_id = g.id AND kind = 'bookmark' AND principal = ?1) AS bookmarked,
              EXISTS(SELECT 1 FROM game_creator_follows WHERE creator_id = c.id AND principal = ?1) AS following
             ${works} WHERE p.id = ?2 AND ${published}`,
          )
          .bind(principal, publicationId)
          .first<SocialRow>();
  if (!row) throw new HttpError(404, "NOT_FOUND");
  return {
    gameId: row.gameId,
    creator: { id: row.creatorId, displayName: row.displayName, bio: row.bio },
    likeCount: row.likeCount,
    bookmarkCount: row.bookmarkCount,
    followerCount: row.followerCount,
    ...(principal !== null
      ? { liked: !!row.liked, bookmarked: !!row.bookmarked, following: !!row.following }
      : {}),
  };
}

export async function setGameSocial(
  db: D1Database,
  publicationId: string,
  principal: string,
  kind: GameSocialKind,
  enabled: boolean,
) {
  if (kind === "follow") {
    if (enabled) {
      await db
        .prepare(
          `INSERT INTO game_creator_follows (principal, creator_id)
           SELECT ?1, c.id ${works} WHERE p.id = ?2 AND ${published} AND c.owner <> ?1
           ON CONFLICT DO NOTHING`,
        )
        .bind(principal, publicationId)
        .run();
    } else {
      await db
        .prepare(
          `DELETE FROM game_creator_follows WHERE principal = ?1 AND creator_id =
           (SELECT c.id ${works} WHERE p.id = ?2 AND ${published})`,
        )
        .bind(principal, publicationId)
        .run();
    }
    const state = await gameSocial(db, publicationId, principal);
    if (enabled && !state.following) {
      const owner = await db
        .prepare("SELECT 1 FROM game_creators WHERE id = ? AND owner = ?")
        .bind(state.creator.id, principal)
        .first();
      if (owner) throw new HttpError(409, "CANNOT_FOLLOW_SELF");
    }
    return state;
  }
  const sql = enabled
    ? `INSERT INTO game_reactions (principal, kind, game_id)
       SELECT ?1, ?2, g.id ${works} WHERE p.id = ?3 AND ${published}
       ON CONFLICT DO NOTHING`
    : `DELETE FROM game_reactions WHERE principal = ?1 AND kind = ?2 AND game_id =
       (SELECT g.id ${works} WHERE p.id = ?3 AND ${published})`;
  await db.prepare(sql).bind(principal, kind, publicationId).run();
  return gameSocial(db, publicationId, principal);
}

export async function creatorWorks(
  db: D1Database,
  creatorId: string,
  after: string,
  limit: number,
) {
  const [creatorBatch, worksBatch] = await db.batch([
    db
      .prepare(
        `SELECT id, display_name AS displayName, bio,
           (SELECT COUNT(*) FROM game_creator_follows WHERE creator_id = game_creators.id) AS followerCount
         FROM game_creators WHERE id = ?`,
      )
      .bind(creatorId),
    db
      .prepare(
        `SELECT p.id AS publicationId, g.id AS gameId, v.title, v.summary
         ${works} WHERE ${published} AND c.id = ? AND p.id > ?
         ORDER BY p.id LIMIT ?`,
      )
      .bind(creatorId, after, limit + 1),
  ]);
  const creator = (creatorBatch as D1Result<Creator & { followerCount: number }>).results[0];
  if (!creator) throw new HttpError(404, "NOT_FOUND");
  const results = (
    worksBatch as D1Result<{
      publicationId: string;
      gameId: string;
      title: string;
      summary: string;
    }>
  ).results;
  const items = results.slice(0, limit);
  return {
    creator,
    items,
    nextAfter: results.length > limit ? (items.at(-1)?.publicationId ?? null) : null,
  };
}

export async function socialLibrary(
  db: D1Database,
  principal: string,
  kind: GameSocialKind,
  after: string,
  limit: number,
) {
  if (kind === "follow") {
    return listWorks(
      db,
      "EXISTS (SELECT 1 FROM game_creator_follows f WHERE f.creator_id = c.id AND f.principal = ?)",
      [principal],
      after,
      limit,
    );
  }
  return listWorks(
    db,
    "EXISTS (SELECT 1 FROM game_reactions r WHERE r.game_id = g.id AND r.principal = ? AND r.kind = ?)",
    [principal, kind],
    after,
    limit,
  );
}

async function listWorks(
  db: D1Database,
  predicate: string,
  args: string[],
  after: string,
  limit: number,
) {
  const { results } = await db
    .prepare(
      `SELECT p.id AS publicationId, g.id AS gameId, v.title, v.summary
       ${works} WHERE ${published} AND ${predicate} AND p.id > ?
       ORDER BY p.id LIMIT ?`,
    )
    .bind(...args, after, limit + 1)
    .all<{ publicationId: string; gameId: string; title: string; summary: string }>();
  const items = results.slice(0, limit);
  return {
    items,
    nextAfter: results.length > limit ? (items.at(-1)?.publicationId ?? null) : null,
  };
}

export function ownCreator(db: D1Database, principal: string) {
  return db
    .prepare("SELECT id, display_name AS displayName, bio FROM game_creators WHERE owner = ?")
    .bind(principal)
    .first<Creator>();
}

export function updateCreator(db: D1Database, principal: string, displayName: string, bio: string) {
  return db
    .prepare(
      `INSERT INTO game_creators (id, owner, display_name, bio)
       VALUES (lower(hex(randomblob(16))), ?, ?, ?)
       ON CONFLICT(owner) DO UPDATE SET display_name = excluded.display_name, bio = excluded.bio
       RETURNING id, display_name AS displayName, bio`,
    )
    .bind(principal, displayName, bio)
    .first<Creator>();
}
