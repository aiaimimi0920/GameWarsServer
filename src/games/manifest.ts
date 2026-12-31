import { HttpError } from "../http";

export const MAX_GAME_TOTAL_BYTES = 1_073_741_824; // 1 GiB
export const MAX_GAME_BLOB_BYTES = 33_554_432; // 32 MiB
export const MAX_SLICE_PRELOAD_BYTES = 26_214_400; // 25 MiB
export const MAX_GAME_FILE_COUNT = 512;
export const MIN_CLIP_DURATION_MS = 10_000;
export const MAX_CLIP_DURATION_MS = 15_000;

export type GameOrientation = "portrait" | "landscape" | "adaptive";
export type GameControl = "touch" | "keyboard" | "mouse" | "gamepad";

export interface GameClipSpec {
  title: string;
  clipPath: string;
  durationMs: number;
}

export interface GameClimaxSliceSpec {
  id: string;
  title: string;
  loadoutTags: string[];
  clipPath: string;
  durationMs: number;
  preloadFiles: string[];
  preloadBytes: number;
  presetPath: string;
}

export interface ValidatedGameFile {
  path: string;
  sha256: string;
  size: number;
  contentType: string;
}

export interface ValidatedGameBundle {
  slug: string;
  title: string;
  summary: string;
  orientation: GameOrientation;
  controls: GameControl[];
  entry: string;
  totalBytes: number;
  bootFiles: string[];
  overviewClip: GameClipSpec | null;
  climaxSlices: GameClimaxSliceSpec[];
  files: ValidatedGameFile[];
  manifestJson: string;
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const ALLOWED_CONTROLS = new Set<GameControl>(["touch", "keyboard", "mouse", "gamepad"]);

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".bin": "application/octet-stream",
  ".pck": "application/octet-stream",
  ".data": "application/octet-stream",
};

export function parseGameSlug(raw: unknown): string {
  if (typeof raw !== "string" || raw.length < 2 || raw.length > 64 || !SLUG_RE.test(raw)) {
    throw new HttpError(400, "INVALID_GAME_SLUG");
  }
  return raw;
}

export function parseGameLabel(raw: unknown): string {
  if (typeof raw !== "string" || !LABEL_RE.test(raw)) {
    throw new HttpError(400, "INVALID_VERSION_LABEL");
  }
  return raw;
}

export function parseGameTitle(raw: unknown, code = "INVALID_GAME_TITLE"): string {
  if (typeof raw !== "string") throw new HttpError(400, code);
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 120 || /\p{Cc}/u.test(trimmed)) {
    throw new HttpError(400, code);
  }
  return trimmed;
}

export function parseGameSummary(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") throw new HttpError(400, "INVALID_GAME_SUMMARY");
  const trimmed = raw.trim();
  if (trimmed.length > 240 || /\p{Cc}/u.test(trimmed)) {
    throw new HttpError(400, "INVALID_GAME_SUMMARY");
  }
  return trimmed;
}

export function parseGameOrientation(raw: unknown): GameOrientation {
  if (raw === "portrait" || raw === "landscape" || raw === "adaptive") return raw;
  throw new HttpError(400, "INVALID_GAME_ORIENTATION");
}

export function parseGameControls(raw: unknown): GameControl[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) {
    throw new HttpError(400, "INVALID_GAME_CONTROLS");
  }
  const seen = new Set<GameControl>();
  for (const item of raw) {
    if (typeof item !== "string" || !ALLOWED_CONTROLS.has(item as GameControl)) {
      throw new HttpError(400, "INVALID_GAME_CONTROLS");
    }
    seen.add(item as GameControl);
  }
  return [...seen];
}

const GAME_PATH_CHARS = /^[A-Za-z0-9._/-]+$/;
// 段边界之间不能是空串、单点或双点；不为每个路径创建分段数组。
const INVALID_GAME_SEGMENT = /(?:^|\/)\.{0,2}(?:\/|$)/;

export function safeGamePath(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > 180 ||
    !GAME_PATH_CHARS.test(raw) ||
    INVALID_GAME_SEGMENT.test(raw)
  ) {
    throw new HttpError(400, "INVALID_GAME_FILE_PATH");
  }
  return raw;
}

export function knownGameContentType(filePath: string): string | undefined {
  const dot = filePath.lastIndexOf(".");
  const ext = dot >= 0 ? filePath.slice(dot).toLowerCase() : "";
  return MIME_BY_EXT[ext];
}

export function contentTypeForGamePath(filePath: string): string {
  const mime = knownGameContentType(filePath);
  if (!mime) throw new HttpError(422, "UNSUPPORTED_GAME_FILE_TYPE");
  return mime;
}

function parseDurationMs(raw: unknown): number {
  if (
    typeof raw !== "number" ||
    !Number.isSafeInteger(raw) ||
    raw < MIN_CLIP_DURATION_MS ||
    raw > MAX_CLIP_DURATION_MS
  ) {
    throw new HttpError(422, "CLIP_DURATION_OUT_OF_RANGE");
  }
  return raw;
}

export function validateGameBundleInput(
  rawManifest: unknown,
  rawFiles: unknown,
  expectedSlug?: string,
): ValidatedGameBundle {
  if (!rawManifest || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
    throw new HttpError(400, "INVALID_GAME_MANIFEST");
  }
  const m = rawManifest as Record<string, unknown>;
  if (m.schemaVersion !== 1) throw new HttpError(422, "UNSUPPORTED_GAME_SCHEMA_VERSION");
  const slug = parseGameSlug(m.slug);
  if (expectedSlug && slug !== expectedSlug) throw new HttpError(422, "GAME_SLUG_MISMATCH");
  const title = parseGameTitle(m.title);
  const summary = parseGameSummary(m.summary);
  const orientation = parseGameOrientation(m.orientation);
  const controls = parseGameControls(m.controls);
  const entry = safeGamePath(m.entry);
  if (!entry.endsWith(".html")) throw new HttpError(422, "INVALID_GAME_ENTRY");

  if (!Array.isArray(rawFiles) || rawFiles.length < 1 || rawFiles.length > MAX_GAME_FILE_COUNT) {
    throw new HttpError(422, "INVALID_GAME_FILE_LIST");
  }
  const fileMap = new Map<string, ValidatedGameFile>();
  let totalBytes = 0;
  for (const item of rawFiles) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(400, "INVALID_GAME_FILE_LIST");
    }
    const f = item as Record<string, unknown>;
    const path = safeGamePath(f.path);
    if (fileMap.has(path)) throw new HttpError(422, "DUPLICATE_GAME_FILE_PATH");
    if (typeof f.sha256 !== "string" || !HEX64_RE.test(f.sha256)) {
      throw new HttpError(400, "INVALID_BLOB_SHA256");
    }
    if (
      typeof f.size !== "number" ||
      !Number.isSafeInteger(f.size) ||
      f.size < 1 ||
      f.size > MAX_GAME_BLOB_BYTES
    ) {
      throw new HttpError(422, "GAME_FILE_SIZE_OUT_OF_RANGE");
    }
    const contentType = contentTypeForGamePath(path);
    totalBytes += f.size;
    if (totalBytes > MAX_GAME_TOTAL_BYTES) {
      throw new HttpError(422, "GAME_TOTAL_SIZE_EXCEEDED");
    }
    fileMap.set(path, { path, sha256: f.sha256, size: f.size, contentType });
  }

  const requireFile = (p: unknown, expectedExt?: string): ValidatedGameFile => {
    // 精确命中的键已通过文件表的路径校验；未命中仍先区分非法路径与错误扩展名。
    const found = typeof p === "string" ? fileMap.get(p) : undefined;
    const clean = found?.path ?? safeGamePath(p);
    if (expectedExt && !clean.toLowerCase().endsWith(expectedExt)) {
      throw new HttpError(422, "INVALID_GAME_MANIFEST_REF");
    }
    if (!found) throw new HttpError(422, "MISSING_REFERENCED_GAME_FILE");
    return found;
  };

  const entryFile = requireFile(entry);
  if (!Array.isArray(m.bootFiles) || m.bootFiles.length < 1 || m.bootFiles.length > 64) {
    throw new HttpError(422, "INVALID_BOOT_FILES");
  }
  const boot = new Set<string>();
  let baseBytes = entryFile.size;
  for (const ref of m.bootFiles) {
    const file = requireFile(ref);
    if (boot.has(file.path)) continue;
    boot.add(file.path);
    if (file.path !== entry) baseBytes += file.size;
  }
  // 保留清单声明的顺序和成员；仅计算预算时隐式包含入口。
  const bootFiles = [...boot];
  boot.add(entry);

  let overviewClip: GameClipSpec | null = null;
  if (m.overviewClip !== undefined && m.overviewClip !== null) {
    if (typeof m.overviewClip !== "object" || Array.isArray(m.overviewClip)) {
      throw new HttpError(400, "INVALID_OVERVIEW_CLIP");
    }
    const oc = m.overviewClip as Record<string, unknown>;
    overviewClip = {
      title: parseGameTitle(oc.title, "INVALID_CLIP_TITLE"),
      clipPath: requireFile(oc.clipPath, ".mp4").path,
      durationMs: parseDurationMs(oc.durationMs),
    };
  }

  if (!Array.isArray(m.climaxSlices) || m.climaxSlices.length < 1 || m.climaxSlices.length > 3) {
    throw new HttpError(422, "CLIMAX_SLICES_REQUIRED");
  }
  const seenSlices = new Set<string>();
  const climaxSlices: GameClimaxSliceSpec[] = [];
  for (const rawSlice of m.climaxSlices) {
    if (!rawSlice || typeof rawSlice !== "object" || Array.isArray(rawSlice)) {
      throw new HttpError(400, "INVALID_CLIMAX_SLICE");
    }
    const s = rawSlice as Record<string, unknown>;
    const id = parseGameSlug(s.id);
    if (seenSlices.has(id)) throw new HttpError(422, "DUPLICATE_CLIMAX_SLICE_ID");
    seenSlices.add(id);
    const sliceTitle = parseGameTitle(s.title, "INVALID_SLICE_TITLE");
    if (!Array.isArray(s.loadoutTags) || s.loadoutTags.length < 1 || s.loadoutTags.length > 6) {
      throw new HttpError(422, "INVALID_SLICE_LOADOUT_TAGS");
    }
    const loadoutTags = s.loadoutTags.map((tag) =>
      parseGameTitle(tag, "INVALID_SLICE_LOADOUT_TAGS"),
    );
    const clipFile = requireFile(s.clipPath, ".mp4");
    const presetFile = requireFile(s.presetPath, ".json");
    const durationMs = parseDurationMs(s.durationMs);
    if (!Array.isArray(s.preloadFiles) || s.preloadFiles.length > 64) {
      throw new HttpError(422, "INVALID_SLICE_PRELOAD_FILES");
    }
    const preload = new Set<string>();
    let preloadBytes = baseBytes + (boot.has(presetFile.path) ? 0 : presetFile.size);
    for (const ref of s.preloadFiles) {
      const file = requireFile(ref);
      if (preload.has(file.path)) continue;
      preload.add(file.path);
      if (file.path !== presetFile.path && !boot.has(file.path)) preloadBytes += file.size;
    }
    if (preloadBytes > MAX_SLICE_PRELOAD_BYTES) {
      throw new HttpError(422, "SLICE_PRELOAD_BUDGET_EXCEEDED");
    }
    climaxSlices.push({
      id,
      title: sliceTitle,
      loadoutTags,
      clipPath: clipFile.path,
      durationMs,
      preloadFiles: [...preload],
      preloadBytes,
      presetPath: presetFile.path,
    });
  }

  const normalizedManifest = {
    schemaVersion: 1,
    slug,
    title,
    summary,
    orientation,
    controls,
    entry,
    bootFiles,
    overviewClip,
    climaxSlices,
  };

  return {
    ...normalizedManifest,
    totalBytes,
    files: [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
    manifestJson: JSON.stringify(normalizedManifest),
  };
}

export async function inspectMp4DurationMs(
  totalSize: number,
  readAt: (offset: number, length: number) => Promise<Uint8Array> | Uint8Array,
): Promise<number> {
  if (!Number.isSafeInteger(totalSize) || totalSize < 32) {
    throw new HttpError(422, "INVALID_CLIP_MP4");
  }

  async function readBoxHeader(offset: number, limitEnd: number) {
    const avail = limitEnd - offset;
    if (avail < 8) throw new HttpError(422, "INVALID_CLIP_MP4");
    const head = await readAt(offset, Math.min(16, avail));
    if (head.byteLength < 8) throw new HttpError(422, "INVALID_CLIP_MP4");
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const size32 = view.getUint32(0, false);
    const type = String.fromCharCode(head[4] ?? 0, head[5] ?? 0, head[6] ?? 0, head[7] ?? 0);
    let headerLen = 8;
    let boxSize = size32;
    if (size32 === 1) {
      if (head.byteLength < 16) throw new HttpError(422, "INVALID_CLIP_MP4");
      const large = Number(view.getBigUint64(8, false));
      if (!Number.isSafeInteger(large)) throw new HttpError(422, "INVALID_CLIP_MP4");
      headerLen = 16;
      boxSize = large;
    } else if (size32 === 0) {
      boxSize = limitEnd - offset;
    }
    if (boxSize < headerLen || offset + boxSize > limitEnd) {
      throw new HttpError(422, "INVALID_CLIP_MP4");
    }
    return { headerLen, type, boxSize };
  }

  let offset = 0;
  let seenFtyp = false;
  let topBoxes = 0;
  while (offset < totalSize) {
    topBoxes += 1;
    if (topBoxes > 64) throw new HttpError(422, "INVALID_CLIP_MP4");
    const { headerLen, type, boxSize } = await readBoxHeader(offset, totalSize);
    if (offset === 0) {
      if (type !== "ftyp" || boxSize < 16) throw new HttpError(422, "INVALID_CLIP_MP4");
      seenFtyp = true;
    }
    if (type === "moov") {
      if (!seenFtyp) throw new HttpError(422, "INVALID_CLIP_MP4");
      let childOffset = offset + headerLen;
      const moovEnd = offset + boxSize;
      let children = 0;
      while (childOffset < moovEnd) {
        children += 1;
        if (children > 64) throw new HttpError(422, "INVALID_CLIP_MP4");
        const child = await readBoxHeader(childOffset, moovEnd);
        if (child.type === "mvhd") {
          const payloadLen = child.boxSize - child.headerLen;
          if (payloadLen < 20) throw new HttpError(422, "INVALID_CLIP_MP4");
          const payload = await readAt(childOffset + child.headerLen, Math.min(64, payloadLen));
          const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
          const version = payload[0];
          let timescale = 0;
          let duration = 0;
          if (version === 0) {
            if (payload.byteLength < 20) throw new HttpError(422, "INVALID_CLIP_MP4");
            timescale = view.getUint32(12, false);
            duration = view.getUint32(16, false);
          } else if (version === 1) {
            if (payload.byteLength < 32) throw new HttpError(422, "INVALID_CLIP_MP4");
            timescale = view.getUint32(20, false);
            duration = Number(view.getBigUint64(24, false));
          } else {
            throw new HttpError(422, "INVALID_CLIP_MP4");
          }
          if (timescale <= 0 || duration <= 0 || !Number.isSafeInteger(duration)) {
            throw new HttpError(422, "INVALID_CLIP_MP4");
          }
          const durationMs = Math.round((duration * 1000) / timescale);
          if (durationMs < MIN_CLIP_DURATION_MS || durationMs > MAX_CLIP_DURATION_MS) {
            throw new HttpError(422, "CLIP_DURATION_OUT_OF_RANGE");
          }
          return durationMs;
        }
        childOffset += child.boxSize;
      }
      throw new HttpError(422, "INVALID_CLIP_MP4");
    }
    offset += boxSize;
  }
  throw new HttpError(422, "INVALID_CLIP_MP4");
}
