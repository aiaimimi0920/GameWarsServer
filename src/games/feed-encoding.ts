import { PublicJsonBody } from "../traffic/cache";
import { objectCard } from "./feed-manifests";
import type { listGameFeed } from "./records";

export type Page = Awaited<ReturnType<typeof listGameFeed>>;
type Card = Page["items"][number];
export type CardBytes = ReadonlyMap<Card, Uint8Array>;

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

// 仅按公开卡对象的引用命中。变更卡和增量投影都是新对象，必须重新编码；不扫描用户文本。
export function encodePageBytes(
  page: Page,
  tuples: boolean,
  previous?: CardBytes,
  index?: Map<Card, Uint8Array>,
) {
  const { items, ...metadata } = page;
  const suffix = encoder.encode(`],${JSON.stringify(metadata).slice(1)}`);
  const parts = items.map(
    (item) =>
      previous?.get(item) ?? encoder.encode(JSON.stringify(tuples ? item : objectCard(item))),
  );
  const size = parts.reduce((n, part) => n + part.byteLength, Math.max(0, items.length - 1));
  const bytes = new Uint8Array(prefix.byteLength + size + suffix.byteLength);
  bytes.set(prefix);
  let pos = prefix.byteLength;
  for (const [i, part] of parts.entries()) {
    if (i) bytes[pos++] = 0x2c; // ,
    bytes.set(part, pos);
    const item = items[i];
    // 索引只指向新正文中的片段，既不复制第二份清单，也不保留上一代的底层缓冲区。
    if (index && item) index.set(item, bytes.subarray(pos, pos + part.byteLength));
    pos += part.byteLength;
  }
  bytes.set(suffix, pos);
  return bytes;
}

export async function encodeNativePage(page: Page, tuples: boolean, previous?: CardBytes) {
  // 多份大清单才值得分卡编码。普通小页仍只做一次 JSON 序列化。
  if (page.items.filter(largeCard).length < 2) {
    return { body: await PublicJsonBody.encode(wirePage(page, tuples)), cards: undefined };
  }
  const cards = new Map<Card, Uint8Array>();
  const body = await PublicJsonBody.fromEncodedJson(encodePageBytes(page, tuples, previous, cards));
  return { body, cards };
}
