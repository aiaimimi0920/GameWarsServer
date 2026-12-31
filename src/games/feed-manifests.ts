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
type TupleFiles = readonly FileTuple[] | PackedManifest;
type Files = TupleFiles | readonly ObjectFile[];

export const MIN_SEGMENT_FILES = 64;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const pathField = encoder.encode('{"path":"');
const hashField = encoder.encode('","sha256":"');
const sizeField = encoder.encode('","size":');
// 三个字段前缀替换元组的左方括号、两个逗号和四个引号，右括号等长替换。
const objectGrowth = pathField.length + hashField.length + sizeField.length - 7;

// 起点位于 [" 之后。只比较安全 ASCII 路径，结束引号不参与排序，前缀不算命中。
function comparePath(bytes: Uint8Array, start: number, path: string) {
  for (let i = 0; i < path.length; i++) {
    const byte = bytes[start + i];
    if (byte === 0x22 || byte === undefined) return -1;
    const diff = byte - path.charCodeAt(i);
    if (diff) return diff;
  }
  return bytes[start + path.length] === 0x22 ? 0 : 1;
}

interface PackedRows {
  bytes: Uint8Array;
  offsets: Uint32Array;
}

// 仅接收 FEED_FILES_SQL 的紧凑子集。逐项匹配到最后一个字节，不能仅按声明行数
// 复用快照，也不能把带转义、非整数或额外字段的文本直接拼入公开 JSON。
export class PackedManifest {
  #data: PackedRows | readonly FileTuple[];

  private constructor(
    raw: string,
    offsets: Uint32Array,
    readonly length: number,
  ) {
    // 每款独立持有，不因一次换版或跨页复用而延长整页缓冲区的寿命。
    this.#data = { bytes: encoder.encode(raw), offsets };
  }

  static fromD1(raw: string, count: number) {
    if (
      !Number.isInteger(count) ||
      count < MIN_SEGMENT_FILES ||
      count > MAX_GAME_FILE_COUNT ||
      raw[0] !== "["
    )
      return;
    // 只核对编码等价性，不重复上架时的摘要校验。第二个字符串为除双引号和反斜线外
    // 的可打印 ASCII。每项最多 180 + 64 + 8 个内容字节和 9 个分隔字节。
    if (raw.length > 1 + count * 261) return;
    const tuple = /\["[A-Za-z0-9._/-]+","[\x20-\x21\x23-\x5b\x5d-\x7e]+",[1-9]\d{0,7}\]/y;
    tuple.lastIndex = 1;
    // 验证通过的文本是纯 ASCII，字符偏移即字节偏移；末项之后用虚拟分隔符收尾。
    const offsets = new Uint32Array(count + 1);
    for (let i = 0; i < count; i++) {
      if (i && raw[tuple.lastIndex++] !== ",") return;
      offsets[i] = tuple.lastIndex;
      if (!tuple.test(raw)) return;
    }
    if (tuple.lastIndex === raw.length - 1 && raw[tuple.lastIndex] === "]") {
      offsets[count] = raw.length;
      return new PackedManifest(raw, offsets, count);
    }
  }

  get bytes() {
    return "bytes" in this.#data ? this.#data.bytes : undefined;
  }

  // 旧客户端也复用同一份紧凑清单。仅对 fromD1 已完整核验的 ASCII 元组改写分隔符，
  // 不展开文件对象，不缓存第二份正文。摘要可含逗号，字段边界只按结束引号定位。
  objectChunk() {
    const rows = this.#data;
    if (!("bytes" in rows)) return;
    // 先报精确长度，等整页分配后直接写入最终位置。捕获本次核验的行，而非可切换的 #data。
    return {
      length: rows.bytes.length + this.length * objectGrowth,
      writeTo: (out: Uint8Array, pos: number) => this.writeObjects(rows, out, pos),
    };
  }

  private writeObjects(rows: PackedRows, out: Uint8Array, pos: number) {
    const { bytes, offsets } = rows;
    out[pos++] = 0x5b;
    for (let i = 0; i < this.length; i++) {
      let src = (offsets[i] as number) + 2;
      const end = (offsets[i + 1] as number) - 2;
      // 顺序复制字段内容，不为每个文件创建两个 subarray 视图。
      out.set(pathField, pos);
      pos += pathField.length;
      while (src < end && bytes[src] !== 0x22) out[pos++] = bytes[src++] as number;
      src += 3;
      out.set(hashField, pos);
      pos += hashField.length;
      while (src < end && bytes[src] !== 0x22) out[pos++] = bytes[src++] as number;
      src += 2;
      out.set(sizeField, pos);
      pos += sizeField.length;
      while (src < end) out[pos++] = bytes[src++] as number;
      out[pos++] = 0x7d;
      out[pos++] = bytes[end + 1] as number; // 逗号或清单的右方括号
    }
  }

  find(path: string) {
    const rows = this.#data;
    if (!("bytes" in rows)) return findDecoded(rows, path);
    let lo = 0;
    let hi = this.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const start = rows.offsets[mid];
      if (start === undefined) return;
      const diff = comparePath(rows.bytes, start + 2, path);
      if (diff === 0) {
        const next = rows.offsets[mid + 1];
        if (next === undefined) return;
        // fromD1 已逐项核验 ["path","sha",size] 的 ASCII 布局，且路径刚刚完整匹配。
        // 只解码摘要，数字最多八位；不重新生成路径字符串或解析整条 JSON。
        const hashStart = start + path.length + 5;
        const hashEnd = rows.bytes.indexOf(0x22, hashStart);
        let size = 0;
        for (let i = hashEnd + 2; i < next - 2; i++) {
          size = size * 10 + (rows.bytes[i] as number) - 0x30;
        }
        return [path, decoder.decode(rows.bytes.subarray(hashStart, hashEnd)), size] as FileTuple;
      }
      if (diff < 0) lo = mid + 1;
      else hi = mid;
    }
  }

  toJSON(): readonly FileTuple[] {
    if ("bytes" in this.#data) {
      this.#data = JSON.parse(decoder.decode(this.#data.bytes)) as FileTuple[];
    }
    return this.#data;
  }
}

function unpack(files: TupleFiles) {
  return files instanceof PackedManifest ? files.toJSON() : files;
}

function asObjects(files: TupleFiles) {
  return unpack(files).map(([path, sha256, size]) => ({ path, sha256, size }));
}

function isTupleList(files: Files): files is TupleFiles {
  return files instanceof PackedManifest || Array.isArray(files[0]);
}

// 原生快照始终保留 D1 元组。仅在实际输出对象格式时展开，已从旧格式边缘正文解析的卡不必再转。
export function objectCard<T extends { files?: Files }>(item: T) {
  const { files } = item;
  return files && isTupleList(files) ? { ...item, files: asObjects(files) } : item;
}

interface Manifest {
  version: string;
  matchKey: string;
  files: TupleFiles;
  recent?: {
    path: string;
    versionId: string;
    file: { sha256: string; size: number; content_type: string };
  }[];
}

// 每个 DB 绑定只保留最近一个原生首屏，最多 20 × 512 项。异步查询始终捕获自己的旧快照。
export type ManifestSnapshot = ReadonlyMap<string, Manifest>;
const previous = new WeakMap<D1Database, ManifestSnapshot>();

function findDecoded(files: readonly FileTuple[], path: string) {
  // safeGamePath 仅允许 ASCII，顺序与 FEED_FILES_SQL 的 BINARY 排序一致。
  let lo = 0;
  let hi = files.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const file = files[mid];
    if (!file) return;
    if (file[0] === path) return file;
    if (file[0] < path) lo = mid + 1;
    else hi = mid;
  }
}

export function manifestFileHint(db: D1Database, pubId: string, path: string) {
  const entry = previous.get(db)?.get(pubId);
  if (!entry) return;
  // 交错 Range 请求复用文件元数据；生命周期跟随清单，发布状态仍逐次查 D1。
  if (entry.recent) {
    for (const hint of entry.recent) if (hint.path === path) return hint;
  }
  // 与创建版本时使用同一 MIME 表；未知历史类型仍从 D1 读取。
  const mime = knownGameContentType(path);
  if (!mime) return;
  const { files } = entry;
  const file = files instanceof PackedManifest ? files.find(path) : findDecoded(files, path);
  if (!file) return;
  const [, sha256, size] = file;
  const hint = {
    path: file[0],
    versionId: entry.version,
    file: { sha256, size, content_type: mime },
  };
  if (path.length <= 180 && sha256.length === 64) {
    entry.recent ??= [];
    if (entry.recent.length === 4) entry.recent.pop();
    entry.recent.unshift(hint);
  }
  return hint;
}

export function forgetManifest(db: D1Database, pubId: string, versionId: string) {
  const snapshot = previous.get(db);
  if (snapshot?.get(pubId)?.version !== versionId) return;
  // 保留正在进行的 feed 查询捕获的快照，不让一次换版使其他路径逐一双查。
  const next = new Map(snapshot);
  next.delete(pubId);
  previous.set(db, next);
}

export const MIN_REUSED_FILES = 8;

export function manifestSql(count: number) {
  if (!count) return FEED_FILES_SQL;
  // 两个 UUID 和两个有界整数按完整 JSON 元组比较；不一致时同一条查询回表。
  const keys = Array(count).fill("?").join(",");
  return `CASE WHEN json_array(page.publication_id,page.version_id,page.file_count,page.total_bytes)
    IN (${keys}) THEN NULL ELSE ${FEED_FILES_SQL} END`;
}

export function detailManifest(db: D1Database, pubId: string) {
  const snapshot = previous.get(db);
  const entry = snapshot?.get(pubId);
  const key = entry && entry.files.length >= MIN_REUSED_FILES ? entry.matchKey : undefined;
  return { snapshot, key };
}

export function manifestQuery(
  db: D1Database | undefined,
  selection: { after: string; limit: number; filtered: boolean },
) {
  const snapshot = db && previous.get(db);
  if (!snapshot?.size) return { sql: FEED_FILES_SQL, args: [], snapshot };
  const args = [];
  for (const [id, entry] of snapshot) {
    // 小清单仅用于启动路径查找，刷新首屏时仍让 D1 直接返回。
    // 首屏按发布 ID 升序保存。筛选可能只命中末尾，超出页长后仅为大清单追加绑定。
    if (id <= selection.after) continue;
    if (entry.files.length < MIN_REUSED_FILES) continue;
    if (args.length >= selection.limit) {
      if (!selection.filtered) break;
      if (entry.files.length < MIN_SEGMENT_FILES) continue;
    }
    args.push(entry.matchKey);
  }
  return { sql: manifestSql(args.length), args, snapshot };
}

export function manifestFields(
  row: FileRow,
  snapshot?: ManifestSnapshot,
  format: "objects" | "tuples" | "packed" = "objects",
): { files?: Files } {
  if (row.files_json === undefined) return {};
  const tuples = format !== "objects";
  if (row.files_json !== null) {
    if (format === "packed") {
      const packed = PackedManifest.fromD1(row.files_json, row.file_count);
      if (packed) return { files: packed };
    }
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
    // files 仅在 D1 已核对完整四元组时才会复用同一清单。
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
