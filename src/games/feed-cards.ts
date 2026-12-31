import { type ManifestSnapshot, MIN_REUSED_FILES, manifestFields } from "./feed-manifests";

export interface FeedRow {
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

// 仅 D1 与 Worker 之间使用 slicesSql 的定长行。公开正文的键序参与强 ETag，审核详情不带播放地址。
type SliceRow = [string, string, string[], string, number, string[], number, string];

export function decodeSlices(raw: string, basePlay?: string) {
  return (JSON.parse(raw) as SliceRow[]).map(
    ([id, title, loadoutTags, clipPath, durationMs, preloadFiles, preloadBytes, presetPath]) => {
      const slice = {
        id,
        title,
        loadoutTags,
        clipPath,
        durationMs,
        preloadFiles,
        preloadBytes,
        presetPath,
      };
      if (basePlay === undefined) return slice;
      return {
        ...slice,
        clipUrl: `${basePlay}/${clipPath}`,
        presetUrl: `${basePlay}/${presetPath}`,
      };
    },
  );
}

export function mapFeedRow(
  row: FeedRow,
  snapshot?: ManifestSnapshot,
  format?: "tuples" | "packed",
) {
  const pubId = row.publication_id;
  const basePlay = `/v1/games/play/${pubId}`;
  const overview = row.overview_clip_json ? JSON.parse(row.overview_clip_json) : null;
  const slices = decodeSlices(row.slices_json, basePlay);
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
    ...manifestFields(row, snapshot, format),
    publishedAt: row.published_at,
  };
}

interface CardInput {
  fields: Record<string, string | number | null>;
  fieldCount: number;
  smallFiles: string | undefined;
  item: ReturnType<typeof mapFeedRow>;
}

// 直接核对本次 D1 行。文件另行核对，探针计数不是卡片字段；只在未命中时拷贝投影。
function sameFields(row: FeedRow, old: CardInput) {
  let count = 0;
  for (const key in row) {
    if (key === "files_json" || key === "page_size") continue;
    if (row[key as keyof FeedRow] !== old.fields[key]) return false;
    count++;
  }
  return count === old.fieldCount;
}

function matchingInput(
  row: FeedRow,
  snapshot: ManifestSnapshot | undefined,
  inputs?: ReadonlyMap<string, CardInput>,
) {
  const old = inputs?.get(row.publication_id);
  if (!old || row.files_json === undefined) return;
  // SQL NULL 仅表示命中本次查询捕获的文件快照，它可能与编码页来自不同代。
  const sameFiles =
    row.files_json === null
      ? old.item.files && snapshot?.get(row.publication_id)?.files === old.item.files
      : row.files_json === old.smallFiles;
  if (sameFiles && sameFields(row, old)) return old;
}

// 详情和普通分页只借本次查询核对过的卡，不更新原生首屏的输入快照。
export function publicItem(
  row: FeedRow,
  snapshot?: ManifestSnapshot,
  inputs?: ReadonlyMap<string, CardInput>,
) {
  return matchingInput(row, snapshot, inputs)?.item ?? mapFeedRow(row, snapshot, "packed");
}

// 扣掉一份绑定原文后，整页至少省下 1024 个码元。短列表也可能在整页反复出现。
function repeatedField(
  inputs: readonly (CardRow | CardInput["fields"])[],
  key: "boot_files_json" | "slices_json",
) {
  if (inputs.length < 3) return;
  const counts = new Map<string, number>();
  let best: string | undefined;
  let saved = 1023;
  for (const fields of inputs) {
    const value = fields[key];
    if (
      typeof value !== "string" ||
      value.length > 16 * 1024 ||
      (inputs.length - 1) * value.length <= saved
    )
      continue;
    const count = (counts.get(value) ?? 0) + 1;
    counts.set(value, count);
    if (count >= 3 && (count - 1) * value.length > saved) {
      best = value;
      saved = (count - 1) * value.length;
    }
  }
  return best;
}

export function cardTemplates(inputs: ReadonlyMap<string, CardInput> | CardRow[]) {
  const rows = Array.isArray(inputs)
    ? inputs
    : Array.from(inputs.values(), (input) => input.fields);
  return {
    boot: repeatedField(rows, "boot_files_json"),
    slices: repeatedField(rows, "slices_json"),
  };
}

export type CardRow = Omit<FeedRow, "boot_files_json" | "slices_json"> & {
  boot_files_json: string | null;
  slices_json: string | null;
};

export type PageRow = CardRow & { page_size: number };

function completeCard(row: CardRow): row is FeedRow {
  return typeof row.boot_files_json === "string" && typeof row.slices_json === "string";
}

export function restoreCard<T extends CardRow>(
  row: T,
  templates?: ReturnType<typeof cardTemplates>,
) {
  // 仅填充本次查询独占的行，不拷贝整行或修改快照。两个原列都非 SQL NULL。
  if (row.boot_files_json === null && templates?.boot) row.boot_files_json = templates.boot;
  if (row.slices_json === null && templates?.slices) row.slices_json = templates.slices;
  if (!completeCard(row)) throw new Error("MISSING_FEED_CARD_TEMPLATE");
  return row;
}

// 仅保留最近已编码首屏的输入，不持有大清单的 D1 原文或对更早一代的引用。
export function nativeCards(previous?: {
  inputs: ReadonlyMap<string, CardInput>;
  templates: ReturnType<typeof cardTemplates>;
}) {
  const inputs = new Map<string, CardInput>();
  function mapRow(row: FeedRow & { page_size: number }, snapshot?: ManifestSnapshot) {
    const old = matchingInput(row, snapshot, previous?.inputs);
    if (old) {
      inputs.set(row.publication_id, old);
      return old.item;
    }
    const { files_json, page_size: _size, ...fields } = row;
    const item = mapFeedRow(row, snapshot, "packed");
    const smallFiles = row.file_count < MIN_REUSED_FILES ? (files_json ?? undefined) : undefined;
    const values = Object.values(fields);
    const units = values.reduce<number>(
      (n, v) => n + (typeof v === "string" ? v.length : 0),
      smallFiles?.length ?? 0,
    );
    if (units <= 64 * 1024)
      inputs.set(row.publication_id, { fields, fieldCount: values.length, smallFiles, item });
    return item;
  }
  return { inputs, mapRow, templates: previous?.templates };
}

export type NativeCards = ReturnType<typeof nativeCards>;
