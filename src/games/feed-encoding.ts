import { PublicJsonBody } from "../traffic/cache";
import { MIN_REUSED_FILES, MIN_SEGMENT_FILES, objectCard, PackedManifest } from "./feed-manifests";
import type { readFeedPage } from "./records";

export type Page = Awaited<ReturnType<typeof readFeedPage>>;
type Card = Page["items"][number];
type Segment = Card | NonNullable<Card["files"]>;
type Chunk = Uint8Array | { length: number; writeTo(out: Uint8Array, pos: number): void };
export type CardBytes = ReadonlyMap<Segment, Uint8Array>;

const encoder = new TextEncoder();
const prefix = encoder.encode('{"items":[');
const comma = encoder.encode(",");
const filesField = ',"files":';
const unchangedEnd = encoder.encode(',"filesUnchanged":true}');

// 与 D1 跳过子查询的门槛独立：小清单整页编码比逐卡分配和拷贝更便宜。
export function largeCard(item: Card) {
  return (item.files?.length ?? 0) >= MIN_SEGMENT_FILES;
}

export function wirePage(page: Page, tuples: boolean) {
  return tuples ? page : { ...page, items: page.items.map(objectCard) };
}

function encodeCard(item: Card, tuples: boolean, previous?: CardBytes) {
  const whole = previous?.get(item);
  const manifest = item.files && previous?.get(item.files);
  if (whole) {
    // 两段都指向同一份公开正文；换页后按卡内偏移重建清单视图。
    const offset = manifest ? manifest.byteOffset - whole.byteOffset : 0;
    return { chunks: [whole], offset, length: manifest?.byteLength ?? 0 };
  }
  // 已分段的页也索引可由 D1 复用的中型清单，元数据变化时不必重写文件行。
  if (!item.files || item.files.length < MIN_REUSED_FILES) {
    const bytes = encoder.encode(JSON.stringify(tuples ? item : objectCard(item)));
    return { chunks: [bytes], offset: 0, length: 0 };
  }
  // 保持 mapFeedRow 的字段顺序。只按 D1 复核后保留的同一清单复用，不扫描用户文本。
  const { files, publishedAt, ...head } = item;
  const start = encoder.encode(`${JSON.stringify(head).slice(0, -1)}${filesField}`);
  const payload =
    manifest ??
    (files instanceof PackedManifest ? (tuples ? files.bytes : files.objectChunk()) : undefined) ??
    encoder.encode(JSON.stringify(tuples ? files : objectCard(item).files));
  const end = encoder.encode(`,${JSON.stringify({ publishedAt }).slice(1)}`);
  return { chunks: [start, payload, end], offset: start.byteLength, length: payload.length };
}

export function encodePageBytes(
  page: Page,
  tuples: boolean,
  previous?: CardBytes,
  index?: Map<Segment, Uint8Array>,
) {
  const { items, ...metadata } = page;
  const parts = items.map((item) => encodeCard(item, tuples, previous));
  return joinCards(
    parts,
    metadata,
    index &&
      ((i, bytes) => {
        const item = items[i];
        const part = parts[i];
        if (!item || !part) return;
        index.set(item, bytes);
        if (part.length && item.files) {
          index.set(item.files, bytes.subarray(part.offset, part.offset + part.length));
        }
      }),
  );
}

export function withoutFiles({ files: _files, ...card }: Card) {
  return { ...card, filesUnchanged: true as const };
}

export function encodeDeltaBytes(
  page: Page,
  tuples: boolean,
  cards: CardBytes,
  trimmed: Set<Card>,
) {
  const { items, ...metadata } = page;
  const parts = items.map((item) => {
    if (!trimmed.has(item)) return encodeCard(item, tuples, cards);
    const whole = cards.get(item);
    const manifest = item.files && cards.get(item.files);
    if (!whole || !manifest)
      return { chunks: [encoder.encode(JSON.stringify(withoutFiles(item)))] };
    // 两个视图来自同一公开卡。按编码时记下的字节边界跳过 ASCII 字段名和清单，
    // 保留 publishedAt，替换末尾的 }。不扫描用户文本，也不改写公开缓存。
    const offset = manifest.byteOffset - whole.byteOffset;
    return {
      chunks: [
        whole.subarray(0, offset - filesField.length),
        whole.subarray(offset + manifest.length, -1),
        unchangedEnd,
      ],
    };
  });
  return joinCards(parts, metadata);
}

function writeChunks(bytes: Uint8Array, pos: number, chunks: Chunk[]) {
  for (const chunk of chunks) {
    if ("writeTo" in chunk) chunk.writeTo(bytes, pos);
    else bytes.set(chunk, pos);
    pos += chunk.length;
  }
  return pos;
}

export function encodeDetail(item: Card, previous?: CardBytes) {
  if (!largeCard(item)) return PublicJsonBody.encode(objectCard(item));
  const { chunks } = encodeCard(item, false, previous);
  const bytes = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
  writeChunks(bytes, 0, chunks);
  return PublicJsonBody.fromEncodedJson(bytes);
}

function pageSuffix(metadata: { nextAfter: string | null }) {
  return encoder.encode(`],${JSON.stringify(metadata).slice(1)}`);
}

// 只借本代完整的对象卡片，按实际顺序拼接；筛选后的卡片在原正文中不一定相邻。
export function encodeObjectSubset({ items, ...metadata }: Page, cards: CardBytes) {
  if (!items.length) return;
  const parts: Uint8Array[] = [prefix];
  for (const item of items) {
    const bytes = cards.get(item);
    if (!bytes) return;
    if (parts.length > 1) parts.push(comma);
    parts.push(bytes);
  }
  return PublicJsonBody.fromEncodedParts(...parts, pageSuffix(metadata));
}

// 公开页和增量页使用相同的 JSON 边界。索引只指向新正文，不保留上一代缓冲区。
export function joinCards(
  parts: { chunks: Chunk[] }[],
  metadata: { nextAfter: string | null },
  record?: (index: number, card: Uint8Array) => void,
) {
  const suffix = pageSuffix(metadata);
  let size = Math.max(0, parts.length - 1);
  for (const { chunks } of parts) for (const chunk of chunks) size += chunk.length;
  const bytes = new Uint8Array(prefix.byteLength + size + suffix.byteLength);
  bytes.set(prefix);
  let pos = prefix.byteLength;
  for (const [i, part] of parts.entries()) {
    if (i) bytes[pos++] = 0x2c; // ,
    const start = pos;
    pos = writeChunks(bytes, pos, part.chunks);
    record?.(i, bytes.subarray(start, pos));
  }
  bytes.set(suffix, pos);
  return bytes;
}

export async function encodeFeedPage(
  page: Page,
  tuples: boolean,
  previous?: CardBytes,
  indexCards = true,
) {
  // 许多中型清单合在一起也可能相当于一份满清单。仅建立首屏索引时承担这笔成本。
  const segment =
    page.items.some(largeCard) ||
    // 普通子页虽小，也可直接复制已有整卡字节，避免重新展开中型清单。
    (!indexCards && previous && page.items.some((item) => previous.has(item))) ||
    (indexCards && page.items.reduce((n, item) => n + (item.files?.length ?? 0), 0) >= 512);
  if (!segment) {
    return { body: await PublicJsonBody.encode(wirePage(page, tuples)), cards: undefined };
  }
  const cards = indexCards ? new Map<Segment, Uint8Array>() : undefined;
  const bytes = encodePageBytes(page, tuples, previous, cards);
  const body = await PublicJsonBody.fromEncodedJson(bytes);
  return { body, cards };
}
