import { HttpError } from "../http";
import { readFeedPage } from "./records";

export type GameSocialKind = "like" | "bookmark" | "follow";

export const isCreatorId = (id: string) => /^[0-9a-f]{32}$/.test(id);
export const isSocialKind = (kind: string): kind is GameSocialKind =>
  kind === "like" || kind === "bookmark" || kind === "follow";

// STRICT TEXT 上的一元 + 保留原值。按版本主键定位后再校验状态和归属，避免非唯一索引范围探测。
const published = `p.state = 'published' AND g.state = 'active' AND +v.state = 'approved'
  AND +v.game_id = g.id AND v.game_revision = g.revision AND p.version_revision = v.revision`;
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

function socialQuery(db: D1Database, publicationId: string, principal: string | null) {
  const flags =
    principal === null
      ? "0 AS liked, 0 AS bookmarked, 0 AS following"
      : `EXISTS(SELECT 1 FROM game_reactions WHERE game_id = g.id AND kind = 'like' AND principal = ?2) AS liked,
       EXISTS(SELECT 1 FROM game_reactions WHERE game_id = g.id AND kind = 'bookmark' AND principal = ?2) AS bookmarked,
       EXISTS(SELECT 1 FROM game_creator_follows WHERE creator_id = c.id AND principal = ?2) AS following,
       c.owner = ?2 AS self`;
  const query = db.prepare(
    `SELECT g.id AS gameId, c.id AS creatorId, c.display_name AS displayName, c.bio,
       (SELECT COUNT(*) FROM game_reactions WHERE game_id = g.id AND kind = 'like') AS likeCount,
       (SELECT COUNT(*) FROM game_reactions WHERE game_id = g.id AND kind = 'bookmark') AS bookmarkCount,
       (SELECT COUNT(*) FROM game_creator_follows WHERE creator_id = c.id) AS followerCount,
       ${flags} ${works} WHERE p.id = ?1 AND ${published}`,
  );
  return principal === null ? query.bind(publicationId) : query.bind(publicationId, principal);
}

function socialState(row: SocialRow | null | undefined, personal: boolean) {
  if (!row) throw new HttpError(404, "NOT_FOUND");
  return {
    gameId: row.gameId,
    creator: { id: row.creatorId, displayName: row.displayName, bio: row.bio },
    likeCount: row.likeCount,
    bookmarkCount: row.bookmarkCount,
    followerCount: row.followerCount,
    ...(personal
      ? { liked: !!row.liked, bookmarked: !!row.bookmarked, following: !!row.following }
      : {}),
  };
}

export async function gameSocial(db: D1Database, publicationId: string, principal: string | null) {
  const row = await socialQuery(db, publicationId, principal).first<SocialRow>();
  return socialState(row, principal !== null);
}

export async function setGameSocial(
  db: D1Database,
  publicationId: string,
  principal: string,
  kind: GameSocialKind,
  enabled: boolean,
) {
  let mutation: D1PreparedStatement;
  if (kind === "follow") {
    const sql = enabled
      ? `INSERT INTO game_creator_follows (principal, creator_id)
         SELECT ?1, c.id ${works} WHERE p.id = ?2 AND ${published} AND c.owner <> ?1
         ON CONFLICT DO NOTHING`
      : `DELETE FROM game_creator_follows WHERE principal = ?1 AND creator_id =
         (SELECT c.id ${works} WHERE p.id = ?2 AND ${published})`;
    mutation = db.prepare(sql).bind(principal, publicationId);
  } else {
    const sql = enabled
      ? `INSERT INTO game_reactions (principal, kind, game_id)
         SELECT ?1, ?2, g.id ${works} WHERE p.id = ?3 AND ${published}
         ON CONFLICT DO NOTHING`
      : `DELETE FROM game_reactions WHERE principal = ?1 AND kind = ?2 AND game_id =
         (SELECT g.id ${works} WHERE p.id = ?3 AND ${published})`;
    mutation = db.prepare(sql).bind(principal, kind, publicationId);
  }
  const [, snapshot] = await db.batch<SocialRow & { self: number }>([
    mutation,
    socialQuery(db, publicationId, principal),
  ]);
  const row = snapshot?.results[0];
  if (kind === "follow" && enabled && row?.self) throw new HttpError(409, "CANNOT_FOLLOW_SELF");
  return socialState(row, true);
}

// 遇到其他作者即可停止探测；小页首页仅探首条，小页续页沿用直接核验。
// LEFT JOIN 保留失效项以推进游标，只有通过版本校验的非空标题才计入结果。
// 仅缺一款且紧邻发布可用时直接顺扫；否则小作者按 owner 反查，避免扫到全站末尾。
const creatorHead = `SELECT id, game_id, version_id, version_revision, state FROM game_publications
  WHERE state = 'published' AND id > ?2 ORDER BY id`;
const creatorRows = `json_group_array(json_array(publicationId, gameId, title, summary))`;
const creatorPage = `WITH sample AS MATERIALIZED (
  SELECT owner, CASE WHEN ?3 <= 3 AND ?2 <> '' THEN ?3 WHEN NOT EXISTS (
    SELECT 1 FROM (${creatorHead} LIMIT CASE WHEN ?3 <= 3 THEN 1 ELSE 3 END) p
    CROSS JOIN games g ON g.id = p.game_id WHERE g.owner <> c.owner) THEN ?3 ELSE 0 END AS budget
  FROM game_creators c WHERE id = ?1 AND EXISTS (SELECT 1 FROM games WHERE owner = c.owner AND state = 'active')
), prefix AS MATERIALIZED (
  SELECT coalesce(max(publicationId), ?2) AS cursor, count(*) AS checked,
    ?3 - count(title) AS needed, ${creatorRows} FILTER (WHERE title IS NOT NULL) AS items
  FROM (
    SELECT p.id AS publicationId, g.id AS gameId, v.title, v.summary
    FROM (${creatorHead} LIMIT coalesce((SELECT budget FROM sample), 0)) p
    LEFT JOIN games g ON g.id = p.game_id AND +g.owner = (SELECT owner FROM sample)
    LEFT JOIN game_versions v ON v.id = p.version_id AND ${published}
    ORDER BY p.id
  )
), plan AS MATERIALIZED (
  SELECT owner, cursor, CASE
    WHEN ?2 <> '' AND NOT EXISTS (SELECT 1 FROM game_publications WHERE state = 'published' AND id > cursor LIMIT 1 OFFSET 2) THEN 1
    WHEN needed = 1 AND EXISTS (
      SELECT 1 FROM (SELECT * FROM game_publications WHERE state = 'published' AND id > cursor ORDER BY id LIMIT 1) p
      CROSS JOIN games g ON g.id = p.game_id
      CROSS JOIN game_versions v ON v.id = p.version_id
      WHERE g.owner = s.owner AND ${published}) THEN 1
    ELSE EXISTS (SELECT 1 FROM games WHERE owner = s.owner AND state = 'active' LIMIT 1 OFFSET 32) END AS scan
  FROM sample s CROSS JOIN prefix
)
SELECT items, CASE WHEN needed > 0 AND checked = (SELECT budget FROM sample) THEN (SELECT ${creatorRows} FROM (
SELECT p.id AS publicationId, g.id AS gameId, v.title, v.summary
  FROM games g CROSS JOIN game_publications p ON p.game_id = g.id
  CROSS JOIN game_versions v ON v.id = p.version_id
  WHERE g.owner = (SELECT owner FROM plan WHERE NOT scan) AND p.id > (SELECT cursor FROM plan) AND ${published}
UNION ALL
SELECT p.id, g.id, v.title, v.summary
  FROM game_publications p CROSS JOIN games g ON g.id = p.game_id
  CROSS JOIN game_versions v ON v.id = p.version_id
  WHERE p.id > (SELECT cursor FROM plan WHERE scan) AND g.owner = (SELECT owner FROM plan) AND ${published}
ORDER BY 1 LIMIT (SELECT needed FROM prefix))) END AS rest FROM prefix`;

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
    db.prepare(creatorPage).bind(creatorId, after, limit + 1),
  ]);
  const creator = (creatorBatch as D1Result<Creator & { followerCount: number }>).results[0];
  if (!creator) throw new HttpError(404, "NOT_FOUND");
  const page = (worksBatch as D1Result<{ items: string; rest: string | null }>).results[0];
  if (!page) throw new Error("Missing creator page");
  const results: [string, string, string, string][] = JSON.parse(page.items);
  if (page.rest) results.push(...JSON.parse(page.rest));
  const items = results
    .slice(0, limit)
    .map(([publicationId, gameId, title, summary]) => ({ publicationId, gameId, title, summary }));
  return {
    creator,
    items,
    nextAfter: results.length > limit ? (items.at(-1)?.publicationId ?? null) : null,
  };
}

// 先沿关系主键探测（超限只多读一条），避免先展开每位作者再全部丢弃。
// 关注按作者和活跃作品分别限额；即使只有一位作者，也不能无界排序其所有游戏。
const followLimit = 256;
const reactionLimit = 128;

// 中等库抽查第 2–13 项；小页的窗口验证和后继探测只在样本有命中时进行。
function sampleRoute(
  head: string,
  eligible: string,
  pageSize: string,
  after: string,
  small: boolean,
) {
  const sample = `FROM (${head} LIMIT 12 OFFSET 1) p`;
  if (!after) {
    const hits = `EXISTS(SELECT 1 ${sample} WHERE EXISTS (${eligible}) LIMIT 1 OFFSET ${small ? 0 : 1})`;
    return `CASE WHEN ${hits} THEN ${small ? "(SELECT route FROM small_plan)" : "'scan'"} ELSE 'personal' END`;
  }
  // 翻页时从样本末尾再查至多 8 个索引项；剩余在架记录不足 21 条就直接顺扫。
  return `(SELECT CASE WHEN hits >= ${small ? pageSize : 2} THEN 'scan'
    WHEN NOT EXISTS (
      SELECT 1 FROM game_publications WHERE state = 'published' AND id > last_id LIMIT 1 OFFSET 7
    ) THEN 'scan'
    ${small ? "WHEN hits > 0 THEN (SELECT route FROM small_plan)" : ""}
    ELSE 'personal' END FROM (SELECT max(p.id) AS last_id, sum(EXISTS (${eligible})) AS hits ${sample}))`;
}

function libraryPage(kind: GameSocialKind, after: string, limit: number, cards: boolean) {
  const follow = kind === "follow";
  const cap = follow ? followLimit : reactionLimit;
  const relations = follow
    ? "SELECT 1 FROM game_creator_follows WHERE principal = ?1"
    : "SELECT 1 FROM game_reactions WHERE principal = ?1 AND kind = ?2";
  // 沿发布游标找作品时先查关系，未命中不读版本。关注需先从游戏定位作者。
  const membership = follow
    ? `game_creators c CROSS JOIN game_creator_follows f ON f.creator_id = c.id AND f.principal = ?1`
    : `game_reactions r CROSS JOIN games g ON g.id = r.game_id CROSS JOIN game_creators c ON c.owner = g.owner`;
  const relation = follow
    ? "c.owner = g.owner"
    : "r.game_id = p.game_id AND r.principal = ?1 AND r.kind = ?2";
  const check = (
    lookupGame: boolean,
  ) => `SELECT 1 FROM ${lookupGame ? "games g CROSS JOIN" : ""} ${membership}
    CROSS JOIN game_versions v ON v.id = p.version_id
    WHERE ${lookupGame ? "g.id = p.game_id AND" : ""} ${relation} AND ${published}`;
  const cursor = follow ? "?2" : "?3";
  const pageSize = follow ? "?3" : "?4";
  // 只有整页（含下一条探针）都可玩且属于该用户，才跳过个人库探测。失效版本也算缺口。
  const head = `SELECT id, game_id, version_id, version_revision, state FROM game_publications
    WHERE state = 'published' AND id > ${cursor} ORDER BY id`;
  const eligible = check(follow);
  const followed = `FROM game_creator_follows f
    CROSS JOIN game_creators c ON c.id = f.creator_id
    CROSS JOIN games g ON g.owner = c.owner AND g.state = 'active'
    WHERE f.principal = ?1`;
  const followedGames = `SELECT g.id, g.revision, g.state, g.slug ${followed}`;
  const reactions = `game_reactions s CROSS JOIN game_publications p ON p.game_id = s.game_id
    CROSS JOIN games g ON g.id = p.game_id CROSS JOIN game_creators c ON c.owner = g.owner`;
  // 只需证明存在更晚的可玩发布，不要求它是下一页首项。第 257 款关注作品只作溢出标记。
  const successor = follow
    ? `coalesce((SELECT CASE WHEN g.ordinal > ${followLimit} THEN 'scan' ELSE 'more' END FROM (
        SELECT g.id, g.revision, g.state, row_number() OVER () AS ordinal ${followed} LIMIT ${followLimit + 1}
      ) g WHERE g.ordinal > ${followLimit} OR EXISTS (
        SELECT 1 FROM game_publications p CROSS JOIN game_versions v ON v.id = p.version_id
        WHERE p.game_id = g.id AND p.id > cutoff AND ${published}) LIMIT 1), 'last')`
    : `CASE WHEN EXISTS (SELECT 1 FROM ${reactions} CROSS JOIN game_versions v ON v.id = p.version_id
        WHERE s.principal = ?1 AND s.kind = ?2 AND p.id > cutoff AND ${published}) THEN 'more' ELSE 'last' END`;
  // 窗口内先尝试多找一条，避免近邻后继恰在关系索引末尾时反查整库。
  const bounded = `(${relations} LIMIT ${cap + 1})`;
  const small = limit <= 3;
  const window = `(SELECT ${follow ? "n / 2" : "n"} FROM budget)`;
  const proof = small
    ? `budget AS (SELECT count(*) AS n FROM ${bounded}),
    page_end AS (
      SELECT p.id FROM (${head} LIMIT ${window}) p
      WHERE EXISTS (${eligible}) LIMIT ${pageSize}
    ), small_plan AS (
      SELECT CASE WHEN found = ${pageSize} THEN 'more'
        WHEN found < ${pageSize} - 1 THEN 'personal'
        ELSE ${successor} END AS route FROM (SELECT max(id) AS cutoff, count(*) AS found FROM page_end)
    ),`
    : "";
  const sampled = sampleRoute(head, eligible, pageSize, after, small);
  const choose = (count: string) => `CASE WHEN ${count} > ${cap} THEN 'scan'
    WHEN ${count} > max(64, 4 * (${pageSize} - 1)) THEN ${sampled}
    ELSE 'personal' END`;
  // 只有小页需要复用计数；常规页直接聚合，省去对单行临时表的读取。
  const strategy = small
    ? `SELECT ${choose("n")} FROM budget`
    : `SELECT ${choose("count(*)")} FROM ${bounded}`;
  // 小页先检查紧邻的补位项；它可用且原窗口只有一个缺口，才免去个人库展开。
  // 已证实有下一页，走 more 重新过滤并只取本页，不能直接复用有缺口的前缀。
  const nearby = small
    ? `WHEN EXISTS (SELECT 1 FROM (${head} LIMIT 1 OFFSET ${pageSize}) p WHERE EXISTS (${eligible}))
        AND NOT EXISTS (SELECT 1 FROM (${head} LIMIT ${pageSize}) p
          WHERE NOT EXISTS (${eligible}) LIMIT 1 OFFSET 1) THEN 'more'`
    : "";
  const plan = `${proof} plan AS MATERIALIZED (
    SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM (${head} LIMIT ${pageSize}) p WHERE NOT EXISTS (${eligible})) THEN 'prefix'
      ${nearby} ELSE (${strategy}) END AS route
  )`;
  // 空作者计入上面的关系预算，但不占作品名额。仅关注需要物化一对多展开。
  const expansion = follow
    ? `, candidates AS MATERIALIZED (
        ${followedGames}
        LIMIT (SELECT CASE WHEN route = 'personal' THEN ${followLimit + 1} ELSE 0 END FROM plan)
      ), probe AS MATERIALIZED (
        SELECT CASE WHEN route <> 'personal' THEN route
          WHEN (SELECT count(*) FROM candidates) > ${followLimit} THEN 'scan' ELSE 'personal' END AS route FROM plan
      )`
    : "";
  const route = `(SELECT route FROM ${follow ? "probe" : "plan"})`;
  // 赞藏先按 game_id 找发布，游标前或已下架的关系不再查游戏和作者。
  const resolved = follow
    ? "candidates g CROSS JOIN game_publications p ON p.game_id = g.id"
    : reactions;
  const personal = follow
    ? `${route} = 'personal'`
    : `s.principal = CASE WHEN ${route} = 'personal' THEN ?1 END AND s.kind = ?2`;
  // 顺扫关注时定位作者本就要读 games，直接复用该行的 slug。赞藏不能把读游戏提前到关系命中前。
  const reuseGame = follow && cards;
  const scanSource = reuseGame
    ? "game_publications p CROSS JOIN games g ON g.id = p.game_id"
    : "game_publications p";
  const slug = reuseGame ? "g.slug" : "(SELECT slug FROM games WHERE id = p.game_id)";
  const scanEligible = reuseGame ? check(false) : eligible;
  const hasMore = small ? `(${route} = 'more')` : "0";
  const take = small ? `${pageSize} - (${route} IN ('more', 'last'))` : pageSize;
  // 连续命中时，第二分支与 head 的快照、在架范围、顺序和上限完全相同，不再重复查关系和版本。
  // 有缺口且个人候选超限时仍须逐项校验；关闭第二分支时给索引一个 NULL 下界，避免空扫。
  return `FROM (
    WITH ${plan}${expansion}
    SELECT p.id, p.game_id, p.version_id, p.published_at, g.slug, 0 AS has_more
      FROM ${resolved}
      CROSS JOIN game_versions v ON v.id = p.version_id
      WHERE ${personal} AND p.id > ${cursor} AND ${published}
    UNION ALL
    SELECT p.id, p.game_id, p.version_id, p.published_at, ${slug}, ${hasMore}
      FROM ${scanSource}
      WHERE p.id > CASE WHEN ${route} <> 'personal' THEN ${cursor} END
        AND p.state = 'published' AND (${route} = 'prefix' OR EXISTS (${scanEligible}))
    ORDER BY 1 LIMIT ${take}
  ) p CROSS JOIN game_versions v ON v.id = p.version_id`;
}

export async function socialLibrary(
  db: D1Database,
  principal: string,
  kind: GameSocialKind,
  after: string,
  limit: number,
  cards = false,
) {
  const args =
    kind === "follow" ? [principal, after, limit + 1] : [principal, kind, after, limit + 1];
  const source = libraryPage(kind, after, limit, cards);
  if (cards) return readFeedPage(db, source, args, limit, "library");
  const query = db
    .prepare(
      `SELECT p.id AS publicationId, p.game_id AS gameId, v.title, v.summary, p.has_more
       ${source}
       ORDER BY p.id LIMIT ?`,
    )
    .bind(...args, limit + 1);
  const { results } = await query.all<{
    publicationId: string;
    gameId: string;
    title: string;
    summary: string;
    has_more: number;
  }>();
  const items = results.slice(0, limit).map(({ publicationId, gameId, title, summary }) => ({
    publicationId,
    gameId,
    title,
    summary,
  }));
  const hasNext = results.length > limit || results[0]?.has_more === 1;
  return {
    items,
    nextAfter: hasNext ? (items.at(-1)?.publicationId ?? null) : null,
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
