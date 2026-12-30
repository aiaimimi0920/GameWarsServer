import { PublicJsonBody } from "../traffic/cache";
import { objectCard } from "./feed-manifests";
import type { listGameFeed } from "./records";

export type Page = Awaited<ReturnType<typeof listGameFeed>>;
type Card = Page["items"][number];
type Segment = Card | NonNullable<Card["files"]>;
export type CardBytes = ReadonlyMap<Segment, Uint8Array>;

const encoder = new TextEncoder();
const prefix = encoder.encode('{"items":[');

// 与 D1 跳过子查询的门槛独立：小清单整页编码比逐卡分配和拷贝更便宜。
const MIN_SEGMENT_FILES = 64;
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
  if (!largeCard(item)) {
    const bytes = encoder.encode(JSON.stringify(tuples ? item : objectCard(item)));
    return { chunks: [bytes], offset: 0, length: 0 };
  }
  // 保持 mapFeedRow 的字段顺序。只按 D1 复核后保留的同一数组复用，不扫描用户文本。
  const { files, publishedAt, ...head } = item;
  const start = encoder.encode(`${JSON.stringify(head).slice(0, -1)},"files":`);
  const payload =
    manifest ?? encoder.encode(JSON.stringify(tuples ? files : objectCard(item).files));
  const end = encoder.encode(`,${JSON.stringify({ publishedAt }).slice(1)}`);
  return { chunks: [start, payload, end], offset: start.byteLength, length: payload.byteLength };
}

export function encodePageBytes(
  page: Page,
  tuples: boolean,
  previous?: CardBytes,
  index?: Map<Segment, Uint8Array>,
) {
  const { items, ...metadata } = page;
  const suffix = encoder.encode(`],${JSON.stringify(metadata).slice(1)}`);
  const parts = items.map((item) => encodeCard(item, tuples, previous));
  let size = Math.max(0, items.length - 1);
  for (const { chunks } of parts) for (const chunk of chunks) size += chunk.byteLength;
  const bytes = new Uint8Array(prefix.byteLength + size + suffix.byteLength);
  bytes.set(prefix);
  let pos = prefix.byteLength;
  for (const [i, part] of parts.entries()) {
    if (i) bytes[pos++] = 0x2c; // ,
    const start = pos;
    for (const chunk of part.chunks) {
      bytes.set(chunk, pos);
      pos += chunk.byteLength;
    }
    const item = items[i];
    // 索引只指向新正文中的片段，既不复制第二份清单，也不保留上一代的底层缓冲区。
    if (index && item) {
      index.set(item, bytes.subarray(start, pos));
      if (part.length && item.files) {
        const offset = start + part.offset;
        index.set(item.files, bytes.subarray(offset, offset + part.length));
      }
    }
  }
  bytes.set(suffix, pos);
  return bytes;
}

export async function encodeNativePage(page: Page, tuples: boolean, previous?: CardBytes) {
  // 多份大清单才值得分卡编码。普通小页仍只做一次 JSON 序列化。
  if (page.items.filter(largeCard).length < 2) {
    return { body: await PublicJsonBody.encode(wirePage(page, tuples)), cards: undefined };
  }
  const cards = new Map<Segment, Uint8Array>();
  const body = await PublicJsonBody.fromEncodedJson(encodePageBytes(page, tuples, previous, cards));
  return { body, cards };
}
