import { knownGameContentType, MAX_GAME_FILE_COUNT } from "./manifest";

// 版本创建时一次写入文件表，换版使用新 ID。只复用公开文件，不缓存可见性或卡片字段。
const FEED_FILES_SQL = `COALESCE((
  SELECT json_group_array(json_array(f.path, f.sha256, f.size))
  FROM (
    SELECT path, sha256, size FROM game_version_files
    WHERE version_id = page.version_id
    ORDER BY path ASC
  ) f
), '[]')`;

interface FileRow {
  publication_id: string;
  version_id: string;
  file_count: number;
  total_bytes: number;
  files_json?: string | null;
}

// 仅 D1 内部使用定长元组，避免每页重复传输、转义上万组字段名。
function feedFiles(raw: string) {
  const files: [string, string, number][] = JSON.parse(raw);
  return files.map(([path, sha256, size]) => ({ path, sha256, size }));
}

interface Manifest {
  version: string;
  bytes: number;
  files: Readonly<ReturnType<typeof feedFiles>>;
}

// 每个 DB 绑定只保留最近一个原生首屏，最多 20 × 512 项。异步查询始终捕获自己的旧快照。
export type ManifestSnapshot = ReadonlyMap<string, Manifest>;
const previous = new WeakMap<D1Database, ManifestSnapshot>();

export function manifestFileHint(db: D1Database, pubId: string, path: string) {
  const entry = previous.get(db)?.get(pubId);
  if (!entry) return;
  // safeGamePath 仅允许 ASCII，顺序与 FEED_FILES_SQL 的 BINARY 排序一致。
  let lo = 0;
  let hi = entry.files.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const file = entry.files[mid];
    if (!file) return;
    if (file.path === path) {
      // 与创建版本时使用同一 MIME 表；未知历史类型仍从 D1 读取。
      const mime = knownGameContentType(path);
      if (!mime) return;
      return {
        versionId: entry.version,
        file: { sha256: file.sha256, size: file.size, content_type: mime },
      };
    }
    if (file.path < path) lo = mid + 1;
    else hi = mid;
  }
}

export function forgetManifest(db: D1Database, pubId: string, versionId: string) {
  const snapshot = previous.get(db);
  if (snapshot?.get(pubId)?.version !== versionId) return;
  // 保留正在进行的 feed 查询捕获的快照，不让一次换版使其他路径逐一双查。
  const next = new Map(snapshot);
  next.delete(pubId);
  previous.set(db, next);
}

export function isNativeFirstPage(url: URL) {
  const params = url.searchParams;
  return (
    params.get("limit") === "20" &&
    !params.has("view") &&
    !params.get("after") &&
    !params.get("q")?.trim()
  );
}

export const MIN_REUSED_FILES = 8;

export function manifestQuery(
  db: D1Database | undefined,
  selection: { publicationId: string } | { after: string; limit: number },
) {
  const snapshot = db && previous.get(db);
  if (!snapshot?.size) return { sql: FEED_FILES_SQL, args: [], snapshot };
  const args = [];
  for (const [id, entry] of snapshot) {
    // 小清单仅用于启动路径查找，刷新首屏时仍让 D1 直接返回，避免多付四个绑定参数。
    // 首屏按发布 ID 升序保存。跳过游标以前的 UUID；筛选造成不命中时由同一查询回表。
    if ("publicationId" in selection ? id !== selection.publicationId : id <= selection.after)
      continue;
    if (entry.files.length < MIN_REUSED_FILES) continue;
    args.push(id, entry.version, entry.files.length, entry.bytes);
    if ("limit" in selection && args.length >= selection.limit * 4) break;
  }
  if (!args.length) return { sql: FEED_FILES_SQL, args, snapshot };
  // 最多 80 个绑定参数。仅在已通过当前发布条件的页内跳过匹配版本的相关子查询。
  const pairs = Array(args.length / 4)
    .fill("(?,?,?,?)")
    .join(",");
  const sql = `CASE WHEN (page.publication_id,page.version_id,page.file_count,page.total_bytes)
    IN (VALUES ${pairs}) THEN NULL ELSE ${FEED_FILES_SQL} END`;
  return { sql, args, snapshot };
}

export function manifestFields(
  row: FileRow,
  snapshot?: ManifestSnapshot,
): { files?: Manifest["files"] } {
  if (row.files_json === undefined) return {};
  if (row.files_json !== null) return { files: feedFiles(row.files_json) };
  const cached = snapshot?.get(row.publication_id);
  if (!cached || cached.version !== row.version_id) throw new Error("MISSING_FEED_MANIFEST");
  return { files: cached.files };
}

interface FeedItem {
  publicationId: string;
  versionId: string;
  fileCount: number;
  totalBytes: number;
  files?: Manifest["files"];
}

export function rememberManifests(db: D1Database, items: FeedItem[], snapshot?: ManifestSnapshot) {
  // 后返回的旧查询不能挤掉已更新的快照。
  if (previous.get(db) !== snapshot) return;
  const next = new Map<string, Manifest>();
  for (const item of items) {
    const { files, fileCount } = item;
    if (!files?.length || files.length !== fileCount || fileCount > MAX_GAME_FILE_COUNT) continue;
    next.set(item.publicationId, { version: item.versionId, bytes: item.totalBytes, files });
  }
  previous.set(db, next);
}
