import { HttpError } from "../http";
import { forgetManifest, manifestFileHint } from "./feed-manifests";

interface FileInfo {
  sha256: string;
  size: number;
  content_type: string;
}

interface Binding {
  version_id: string;
  available: number;
}

interface Hint {
  versionId: string;
  until: number;
  file: FileInfo;
}

// 已创建版本的文件表不可变。只记住文件信息，不记住在架状态或授权结论。
const hints = new WeakMap<D1Database, Map<string, Hint>>();
const MAX_HINTS = 512;
const BINDING = `SELECT p.version_id,
  (p.state = 'published' AND g.state = 'active' AND v.state = 'approved'
   AND v.game_revision = g.revision AND p.version_revision = v.revision) AS available`;
const TABLES = `FROM game_publications p
  JOIN games g ON g.id = p.game_id
  JOIN game_versions v ON v.id = p.version_id AND v.game_id = g.id`;

function requireCurrent(row: Binding | null): asserts row is Binding {
  if (!row) throw new HttpError(404, "NOT_FOUND");
  if (!row.available) throw new HttpError(410, "PUBLICATION_UNLISTED");
}

export async function publishedFile(
  db: D1Database,
  pubId: string,
  path: string,
): Promise<FileInfo> {
  let cache = hints.get(db);
  if (!cache) {
    cache = new Map();
    hints.set(db, cache);
  }
  const key = `${pubId}/${path}`;
  let cached = cache.get(key);
  if (cached && cached.until <= Date.now()) {
    cache.delete(key);
    cached = undefined;
  }
  const hint = cached ?? manifestFileHint(db, pubId, path);
  if (hint) {
    const current = await db
      .prepare(`${BINDING} ${TABLES} WHERE p.id = ?`)
      .bind(pubId)
      .first<Binding>();
    if (!current?.available || current.version_id !== hint.versionId) {
      // 同一旧版的所有路径都已失效。只在换版/下架时扫描有界提示表，保留并发写入的新版。
      const prefix = `${pubId}/`;
      for (const [name, entry] of cache) {
        if (entry.versionId === hint.versionId && name.startsWith(prefix)) cache.delete(name);
      }
      forgetManifest(db, pubId, hint.versionId);
    }
    requireCurrent(current);
    if (current.version_id === hint.versionId) return hint.file;
  }
  // 冷读或跨机房重发布：在同一快照中重新校验绑定并解析文件。
  const row = await db
    .prepare(
      `${BINDING}, f.sha256, f.size, f.content_type ${TABLES}
     LEFT JOIN game_version_files f ON f.version_id = v.id AND f.path = ?
     WHERE p.id = ?`,
    )
    .bind(path, pubId)
    .first<Binding & { sha256: string | null; size: number | null; content_type: string | null }>();
  requireCurrent(row);
  if (!row.sha256 || row.size === null || !row.content_type) {
    throw new HttpError(404, "GAME_FILE_NOT_FOUND");
  }
  const file = { sha256: row.sha256, size: row.size, content_type: row.content_type };
  if (cache.size >= MAX_HINTS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { versionId: row.version_id, until: Date.now() + 60_000, file });
  return file;
}
