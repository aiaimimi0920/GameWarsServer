import { HttpError, uuid } from "../http";
import {
  type PublicJsonBody,
  RevalidatedJson,
  tupleFeedPaths,
  withPublicEdgeCache,
} from "../traffic/cache";
import { cardTemplates, type NativeCards, nativeCards } from "./feed-cards";
import {
  type CardBytes,
  encodeNativePage,
  encodePageBytes,
  largeCard,
  type Page,
  wirePage,
} from "./feed-encoding";
import { listGameFeed, parseFeedQuery } from "./records";

const KNOWN = "X-GameWars-Known-Manifests";
const FORMAT = "X-GameWars-Manifest-Format";
const TUPLES = "tuples-v1";
const CARD_DELTA = "X-GameWars-Card-Delta";

interface CardTransition {
  base: string;
  slots: ReadonlySet<number>;
}

interface EncodedFeed {
  tuples: boolean;
  alternateTag: string | undefined;
  page: Page;
  body: PublicJsonBody;
  cards: CardBytes | undefined;
  transition: CardTransition | undefined;
  inputs: NativeCards["inputs"];
  templates: ReturnType<typeof cardTemplates>;
}

// 每个 DB 最多留一份原生首屏；超大页正常返回，不常驻额外的编码副本。
const recent = new WeakMap<D1Database, EncodedFeed>();
const MAX_ENCODED_BYTES = 2 * 1024 * 1024;

function samePage(page: Page, previous: Page) {
  if (page.nextAfter !== previous.nextAfter || page.items.length !== previous.items.length)
    return false;
  return page.items.every((item, index) => item === previous.items[index]);
}

// 只记录上次完整页的强标签和当前页内已逐字段复核的位置。不保留旧卡、旧正文或客户端提示。
function cardTransition(previous: EncodedFeed | undefined, page: Page) {
  if (!previous) return;
  // 旧客户端也可能先触发新页的回源；只认旧页实际编码过的元组标签。
  const base = previous.tuples ? previous.body.etag : previous.alternateTag;
  if (!base) return;
  const slots = new Set<number>();
  for (const [index, item] of page.items.entries()) {
    if (previous.inputs.get(item.publicationId)?.item === item) slots.add(index);
  }
  return slots.size ? { base, slots } : undefined;
}

function encodeFeed(
  db: D1Database,
  page: Page,
  tuples: boolean,
  inputs: NativeCards["inputs"],
  previous?: EncodedFeed,
) {
  const sameFormat = previous?.tuples === tuples ? previous : undefined;
  const unchanged = previous && samePage(page, previous.page);
  if (sameFormat && unchanged) return sameFormat.body;
  // 同一页交替请求时只额外保留另一种表示的强标签，不保留第二份正文或文件表。
  async function encode() {
    const { body, cards } = await encodeNativePage(page, tuples, sameFormat?.cards);
    if (recent.get(db) === previous) {
      if (body.bytes.byteLength <= MAX_ENCODED_BYTES) {
        const alternateTag = unchanged ? previous?.body.etag : undefined;
        recent.set(db, {
          tuples,
          alternateTag,
          page,
          body,
          inputs,
          cards,
          transition: unchanged ? previous.transition : cardTransition(previous, page),
          templates: cardTemplates(inputs),
        });
      } else recent.delete(db);
    }
    return body;
  }
  return unchanged && previous.alternateTag
    ? new RevalidatedJson(previous.alternateTag, encode)
    : encode();
}

function parseKnown(raw: string) {
  // 每对 UUID 加 ':'，对之间用 ',' 分隔；不允许未限定的变体键进入缓存。
  if (raw.length > 20 * 74 - 1) throw new HttpError(400, "INVALID_MANIFEST_HINT");
  const known = new Map<string, string>();
  for (const pair of raw.split(",")) {
    const publication = pair.slice(0, 36);
    const version = pair.slice(37);
    if (
      pair.length !== 73 ||
      pair[36] !== ":" ||
      !uuid.test(publication) ||
      !uuid.test(version) ||
      known.has(publication)
    ) {
      throw new HttpError(400, "INVALID_MANIFEST_HINT");
    }
    known.set(publication, version);
  }
  return known;
}

// 只对已校验的查询构造共享键。顺序与 Web 请求、发布失效键一致；搜索词单独编码。
function feedCacheUrl(url: URL, query: ReturnType<typeof parseFeedQuery>) {
  let key = `${url.origin}${url.pathname}?limit=${query.limit}`;
  if (query.cards) key += "&view=cards";
  if (query.orientation) key += `&orientation=${query.orientation}`;
  if (query.q) key += `&${new URLSearchParams({ q: query.q })}`;
  if (query.after) key += `&after=${query.after}`;
  return key;
}

export async function publicFeed(
  request: Request,
  url: URL,
  db: D1Database,
  ttl: number,
  ctx?: ExecutionContext,
) {
  const hint = request.headers.get(KNOWN);
  const known = hint === null ? null : parseKnown(hint);
  if (
    known &&
    (request.method !== "GET" ||
      url.searchParams.has("view") ||
      !request.headers.has("If-None-Match"))
  ) {
    throw new HttpError(400, "INVALID_MANIFEST_HINT");
  }
  // 必须按原请求判断协商资格，不能让参数重排后的地址获得元组格式。
  const tuplePath = tupleFeedPaths.get(url.search);
  const tuples = tuplePath !== undefined && request.headers.get(FORMAT) === TUPLES;
  const query = parseFeedQuery(url);
  const cacheUrl = tuples ? url.origin + tuplePath : ttl > 0 ? feedCacheUrl(url, query) : undefined;
  // 缓存和单飞只处理对应格式的完整页；304 不读正文，增量结果不参与共享缓存。
  let loaded: Page | undefined;
  const response = await withPublicEdgeCache(
    request,
    ttl,
    async () => {
      const native = query.limit === 20 && !query.cards && !query.after && !query.q;
      const previous = native ? recent.get(db) : undefined;
      // 客户端提示不作命中依据；可见性、顺序、游标和所有卡片字段都以本次查询为准。
      const cards = native ? nativeCards(previous) : undefined;
      const page = await listGameFeed(db, query, cards);
      if (known) loaded = page;
      return cards ? encodeFeed(db, page, tuples, cards.inputs, previous) : page;
    },
    ctx,
    undefined,
    known
      ? async (headers, body) => {
          // SWR 刷新可能已完成；边缘流与单飞旁路只能靠实际返回的强标签复用快照。
          const tag = headers.get("ETag");
          const cached = recent.get(db);
          const matching =
            cached?.tuples === tuples && cached.body.etag === tag ? cached : undefined;
          let page: Page;
          if (body instanceof Uint8Array) {
            // 只有本次回源或同标签快照可省解析；无快照的单飞加入者直接读共享字节。
            page = loaded ?? matching?.page ?? JSON.parse(new TextDecoder().decode(body));
          } else if (matching) {
            page = matching.page;
          } else {
            page = await new Response(body).json<Page>();
            body = null; // 无同标签快照，解析已消费边缘流。
          }
          // 弱标签、列表、跨代或不同表示都不证明客户端持有这一版完整卡片。
          const transition =
            tuples && request.headers.get(CARD_DELTA) === "refs-v1"
              ? matching?.transition
              : undefined;
          const reuse =
            transition && request.headers.get("If-None-Match") === transition.base
              ? transition
              : undefined;
          return privateDelta(page, tuples, known, headers, tag, body, matching?.cards, reuse);
        }
      : undefined,
    cacheUrl,
  );
  if (!query.cards) response.headers.append("Vary", KNOWN);
  if (tuplePath) response.headers.append("Vary", `${FORMAT}, ${CARD_DELTA}`);
  if (tuples) response.headers.set(FORMAT, TUPLES);
  return response;
}

async function privateDelta(
  page: Page,
  tuples: boolean,
  known: Map<string, string>,
  headers: Headers,
  tag: string | null,
  original: Uint8Array | ReadableStream | null,
  cards: CardBytes | undefined,
  transition: CardTransition | undefined,
) {
  let changed = false;
  const items: (Page["items"][number] & { filesUnchanged?: true })[] = [];
  const reusedCards: [number, string, string, number][] = [];
  for (const [index, item] of page.items.entries()) {
    if (
      known.get(item.publicationId) !== item.versionId ||
      !item.files?.length ||
      item.files.length !== item.fileCount
    ) {
      items.push(item);
      continue;
    }
    changed = true;
    if (transition?.slots.has(index)) {
      reusedCards.push([index, item.publicationId, item.versionId, item.fileCount]);
      continue;
    }
    const { files: _files, ...card } = item;
    items.push({ ...card, filesUnchanged: true });
  }
  headers.set("Cache-Control", "private, no-store");
  // 这是下一轮协商所需的完整页标签，不是当前增量正文的强 ETag。
  if (tag) headers.set("X-GameWars-Feed-ETag", tag);
  headers.delete("ETag");
  headers.delete("Content-Length");
  // 客户端提示全部失效时，正文与本次完整页相同，不再编码上万条文件记录。
  if (!changed && original) return new Response(original, { headers });
  if (original && !(original instanceof Uint8Array)) await original.cancel();
  const projected = { ...page, items, ...(reusedCards.length ? { reusedCards } : {}) };
  if (transition && reusedCards.length) headers.set("X-GameWars-Card-Base", transition.base);
  // 只借用未裁剪的公开卡字节；请求专属的组合不写回索引或缓存。
  if (cards && items.some(largeCard)) {
    return new Response(encodePageBytes(projected, tuples, cards), { headers });
  }
  return Response.json(wirePage(projected, tuples), { headers });
}
