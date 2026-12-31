import { PublicJsonBody } from "../traffic/cache";
import { cardTemplates, type FeedRow, mapFeedRow } from "./feed-cards";
import { joinCards } from "./feed-encoding";

type Templates = ReturnType<typeof cardTemplates>;
type Input = { rows: FeedRow[]; nextAfter: string | null };
type Card = { row: FeedRow; fieldCount: number; bytes: Uint8Array; index: number };
type Encoded = { cards: Map<string, Card>; nextAfter: string | null; body: PublicJsonBody };
type Snapshot = { templates: Templates; encoded?: Encoded };
const recent = new WeakMap<D1Database, Snapshot>();
const encoder = new TextEncoder();
const MAX_BODY_BYTES = 128 * 1024;
const MAX_INPUT_CHARS = 128 * 1024;

function sameRow(row: FeedRow, previous: Card) {
  let count = 0;
  for (const key in row) {
    if (row[key as keyof FeedRow] !== previous.row[key as keyof FeedRow]) return false;
    count++;
  }
  return count === previous.fieldCount;
}

async function encodePage(
  { rows, nextAfter }: Input,
  matches: (Card | undefined)[],
): Promise<Encoded> {
  // 下架补位或排序变化也可借用原卡片，但游标和整页强标签必须重新生成。
  const parts = rows.map((row, index) => ({
    chunks: [matches[index]?.bytes ?? encoder.encode(JSON.stringify(mapFeedRow(row)))],
  }));
  const cards = new Map<string, Card>();
  const bytes = joinCards(parts, { nextAfter }, (index, bytes) => {
    const row = rows[index];
    if (row)
      cards.set(row.publication_id, { row, fieldCount: Object.keys(row).length, bytes, index });
  });
  return { cards, nextAfter, body: await PublicJsonBody.fromEncodedJson(bytes) };
}

function fits(rows: FeedRow[]) {
  let remaining = MAX_INPUT_CHARS;
  for (const row of rows) {
    for (const field of Object.values(row)) {
      if (typeof field === "string") remaining -= field.length;
    }
    if (remaining < 0) return false;
  }
  return true;
}

// 只保留公开 Web 默认首屏。每次仍查 D1，恢复本次绑定的原文后逐行核对，绝不按请求头判命中。
export async function webFeed(db: D1Database, load: (templates?: Templates) => Promise<Input>) {
  const previous = recent.get(db);
  const page = await load(previous?.templates);
  const cached = previous?.encoded;
  let unchanged = cached?.nextAfter === page.nextAfter && cached.cards.size === page.rows.length;
  const matches = page.rows.map((row, index) => {
    const old = cached?.cards.get(row.publication_id);
    const match = old && sameRow(row, old) ? old : undefined;
    if (match?.index !== index) unchanged = false;
    return match;
  });
  if (unchanged && cached) return cached.body;
  const encoded = await encodePage(page, matches);
  // 迟到的旧查询不能覆盖新快照；超预算仍允许保留两列小模板。
  if (recent.get(db) === previous) {
    const next: Snapshot = { templates: cardTemplates(page.rows) };
    if (encoded.body.bytes.byteLength <= MAX_BODY_BYTES && fits(page.rows)) next.encoded = encoded;
    recent.set(db, next);
  }
  return encoded.body;
}
