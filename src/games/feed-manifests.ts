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

type FileTuple = [path: string, sha256: string, size: number];
type ObjectFile = { path: string; sha256: string; size: number };
type Files = readonly FileTuple[] | readonly ObjectFile[];

function asObjects(files: readonly FileTuple[]) {
  return files.map(([path, sha256, size]) => ({ path, sha256, size }));
}

function isTupleList(files: Files): files is readonly FileTuple[] {
  return Array.isArray(files[0]);
}

// 原生快照始终保留 D1 元组。仅在实际输出对象格式时展开，已从旧格式边缘正文解析的卡不必再转。
export function objectCard<T extends { files?: Files }>(item: T) {
  const { files } = item;
  return files && isTupleList(files) ? { ...item, files: asObjects(files) } : item;
}

interface Manifest {
  version: string;
  matchKey: string;
  files: readonly FileTuple[];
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
    const [key, sha256, size] = file;
    if (key === path) {
      // 与创建版本时使用同一 MIME 表；未知历史类型仍从 D1 读取。
      const mime = knownGameContentType(path);
      if (!mime) return;
      return { versionId: entry.version, file: { sha256, size, content_type: mime } };
    }
    if (key < path) lo = mid + 1;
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
    // 小清单仅用于启动路径查找，刷新首屏时仍让 D1 直接返回。
    // 首屏按发布 ID 升序保存。跳过游标以前的 UUID；筛选造成不命中时由同一查询回表。
    if ("publicationId" in selection ? id !== selection.publicationId : id <= selection.after)
      continue;
    if (entry.files.length < MIN_REUSED_FILES) continue;
    args.push(entry.matchKey);
    if ("limit" in selection && args.length >= selection.limit) break;
  }
  if (!args.length) return { sql: FEED_FILES_SQL, args, snapshot };
  // 两个 UUID 和两个有界整数按完整 JSON 元组比较，不截断或哈希。标量 IN 每款只绑定一次，
  // 且只在本次已通过发布条件的页内执行。编码不一致时同一条查询回表。
  const keys = Array(args.length).fill("?").join(",");
  const sql = `CASE WHEN json_array(page.publication_id,page.version_id,page.file_count,page.total_bytes)
    IN (${keys}) THEN NULL ELSE ${FEED_FILES_SQL} END`;
  return { sql, args, snapshot };
}

export function manifestFields(
  row: FileRow,
  snapshot?: ManifestSnapshot,
  tuples = false,
): { files?: Files } {
  if (row.files_json === undefined) return {};
  if (row.files_json !== null) {
    const files: FileTuple[] = JSON.parse(row.files_json);
    return { files: tuples ? files : asObjects(files) };
  }
  const cached = snapshot?.get(row.publication_id);
  if (!cached || cached.version !== row.version_id) throw new Error("MISSING_FEED_MANIFEST");
  return { files: tuples ? cached.files : asObjects(cached.files) };
}

interface FeedItem {
  publicationId: string;
  versionId: string;
  fileCount: number;
  totalBytes: number;
  files?: Files;
}

export function rememberManifests(db: D1Database, items: FeedItem[], snapshot?: ManifestSnapshot) {
  // 后返回的旧查询不能挤掉已更新的快照。
  if (previous.get(db) !== snapshot) return;
  const next = new Map<string, Manifest>();
  for (const item of items) {
    const { files, fileCount } = item;
    if (
      !files?.length ||
      files.length !== fileCount ||
      fileCount > MAX_GAME_FILE_COUNT ||
      !isTupleList(files)
    )
      continue;
    const { publicationId, versionId, totalBytes } = item;
    const cached = snapshot?.get(publicationId);
    // files 仅在 D1 已核对完整四元组时才会复用同一数组。
    next.set(
      publicationId,
      cached?.files === files
        ? cached
        : {
            version: versionId,
            matchKey: JSON.stringify([publicationId, versionId, fileCount, totalBytes]),
            files,
          },
    );
  }
  previous.set(db, next);
}
