import { HttpError, uuid } from "../http";
import {
  PublicJsonBody,
  RevalidatedJson,
  tupleFeedPaths,
  withPublicEdgeCache,
} from "../traffic/cache";
import { cardTemplates, type NativeCards, nativeCards } from "./feed-cards";
import {
  type CardBytes,
  encodeDeltaBytes,
  encodeDetail,
  encodeFeedPage,
  encodeObjectSubset,
  largeCard,
  type Page,
  wirePage,
  withoutFiles,
} from "./feed-encoding";
import { MIN_REUSED_FILES } from "./feed-manifests";
import { parseFeedQuery } from "./feed-query";
import { getPublicGameFeedItem, listGameFeed } from "./records";

const KNOWN = "X-GameWars-Known-Manifests";
const FORMAT = "X-GameWars-Manifest-Format";
const TUPLES = "tuples-v1";
const CARD_DELTA = "X-GameWars-Card-Delta";
const NO_OBJECT_BYTES: CardBytes = new Map();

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
  publicHints?: ReturnType<typeof publicManifestHints>;
  objectSubset?: { page: Page; etag: string; rebuild?: RevalidatedJson["encode"] };
  hotDetail?: { item: Page["items"][number]; body: PublicJsonBody };
  pendingDetails?: Map<Page["items"][number], Promise<PublicJsonBody>>;
}

// 每个 DB 最多留一份原生首屏；超大页正常返回，不常驻额外的编码副本。
const recent = new WeakMap<D1Database, EncodedFeed>();
const MAX_ENCODED_BYTES = 2 * 1024 * 1024;
const MAX_DETAIL_BYTES = 64 * 1024;

// 正文只借当前对象页内的视图，以视图而非跨页复用的卡片为弱键，避免钉住旧页。
const detailBodies = new WeakMap<Uint8Array, PublicJsonBody>();
const detailTags = new WeakMap<Page["items"][number], string>();

// 仅合并同一首屏、同一已复核卡片的在途编码。每个请求仍独立读 D1，失败不留缓存。
function shareDetail(
  page: EncodedFeed,
  item: Page["items"][number],
  encode: () => Promise<PublicJsonBody>,
) {
  page.pendingDetails ??= new Map();
  const pending = page.pendingDetails;
  const running = pending.get(item);
  if (running) return running;
  const result = encode().finally(() => pending.delete(item));
  pending.set(item, result);
  return result;
}

export async function publicFeedItem(db: D1Database, pubId: string, cards: boolean) {
  const previous = cards ? undefined : recent.get(db);
  const item = await getPublicGameFeedItem(db, pubId, cards, previous?.inputs);
  const segments = previous?.tuples ? undefined : previous?.cards;
  if (!previous || previous.inputs.get(pubId)?.item !== item) return encodeDetail(item, segments);
  const bytes = segments?.get(item);
  if (bytes) {
    const cached = detailBodies.get(bytes);
    if (cached) return cached;
    return shareDetail(previous, item, async () => {
      const body = await PublicJsonBody.fromEncodedJson(bytes);
      detailBodies.set(bytes, body);
      return body;
    });
  }
  // 仅元组页的大卡需要昂贵的对象转换。第二次实际输出时才留一份，计入原有首屏预算。
  // 换页自然失效；首次读取、条件命中和小页仍只留标签。
  if (previous.hotDetail?.item === item) return previous.hotDetail.body;
  const tag = detailTags.get(item);
  if (tag) {
    return new RevalidatedJson(tag, async () => {
      const body = await shareDetail(previous, item, () => encodeDetail(item));
      if (
        previous.tuples &&
        largeCard(item) &&
        item.files &&
        previous.cards?.has(item.files) &&
        body.bytes.length <= MAX_DETAIL_BYTES &&
        previous.body.bytes.length + body.bytes.length <= MAX_ENCODED_BYTES &&
        recent.get(db) === previous
      )
        previous.hotDetail = { item, body };
      return body;
    });
  }
  return shareDetail(previous, item, async () => {
    const body = await encodeDetail(item);
    detailTags.set(item, body.etag);
    return body;
  });
}

function samePage(page: Page, previous: Page) {
  if (page.nextAfter !== previous.nextAfter || page.items.length !== previous.items.length)
    return false;
  return page.items.every((item, index) => item === previous.items[index]);
}

// 边缘流只按实际返回的强标签借同格式字节。对象子页不继承首屏的位置引用。
function matchingPage(cached: EncodedFeed | undefined, tuples: boolean, tag: string | null) {
  if (!cached || cached.tuples !== tuples) return;
  if (cached.body.etag === tag) return cached;
  if (!tuples && cached.objectSubset?.etag === tag) {
    return { page: cached.objectSubset.page, cards: cached.cards, transition: undefined };
  }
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
  { inputs }: NativeCards,
  previous?: EncodedFeed,
) {
  const sameFormat = previous?.tuples === tuples ? previous : undefined;
  const unchanged = previous && samePage(page, previous.page);
  if (sameFormat && unchanged) return sameFormat.body;
  // 同一页交替请求时只额外保留另一种表示的强标签，不保留第二份正文或文件表。
  async function encode() {
    const { body, cards } = await encodeFeedPage(page, tuples, sameFormat?.cards);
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

// 只从公开首屏生成一种规范声明；不保留请求头、客户端子集或旧版本组合。
function publicManifestHints(page: Page) {
  const entries = new Map<string, string>();
  for (const item of page.items) {
    if (!item.files || item.files.length < MIN_REUSED_FILES || item.files.length !== item.fileCount)
      continue;
    const { publicationId, versionId } = item;
    if (!uuid.test(publicationId) || !uuid.test(versionId) || entries.has(publicationId))
      return null;
    entries.set(publicationId, versionId);
  }
  if (entries.size < 3) return null;
  const header = Array.from(entries, ([id, version]) => `${id}:${version}`).join(",");
  return { header, entries };
}

function parseKnown(raw: string, cached?: EncodedFeed): ReadonlyMap<string, string> {
  // 每对 UUID 加 ':'，对之间用 ',' 分隔；不允许未限定的变体键进入缓存。
  if (raw.length > 20 * 74 - 1) throw new HttpError(400, "INVALID_MANIFEST_HINT");
  if (cached && raw.length >= 3 * 74 - 1 && cached.page.items.length >= 3) {
    if (cached.publicHints === undefined) cached.publicHints = publicManifestHints(cached.page);
    if (cached.publicHints?.header === raw) return cached.publicHints.entries;
  }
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
  const known = hint === null ? null : parseKnown(hint, recent.get(db));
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
  let localSegments: CardBytes | undefined;
  const response = await withPublicEdgeCache(
    request,
    ttl,
    async () => {
      const native = query.limit === 20 && !query.cards && !query.after && !query.q;
      const previous = query.cards ? undefined : recent.get(db);
      // 客户端提示不作命中依据；可见性、顺序、游标和所有卡片字段都以本次查询为准。
      const cards = native ? nativeCards(previous) : undefined;
      const page = await listGameFeed(db, query, { native: cards, previous: previous?.inputs });
      if (page instanceof PublicJsonBody) return page;
      if (known) loaded = page;
      if (cards) return encodeFeed(db, page, tuples, cards, previous);
      if (query.cards) return page;
      // 查询期间首屏可能已换代。只借查询前捕获的对象格式字节，元组页只能借卡片。
      const index = previous?.cards;
      const segments = previous?.tuples ? undefined : index;
      const same = previous && samePage(page, previous.page) ? previous : undefined;
      if (same && !same.tuples) {
        localSegments = segments;
        return same.body;
      }
      const encode = async () => {
        const subset = segments && encodeObjectSubset(page, segments);
        if (previous && subset) {
          const { body, rebuild } = await subset;
          localSegments = segments;
          previous.objectSubset = { page, etag: body.etag, rebuild };
          return body;
        }
        const encoded = await encodeFeedPage(page, false, segments, !!known);
        localSegments = encoded.cards;
        // 元组页不能借对象字节，仍只存一组已复核卡片的顺序、游标和对象标签。
        if (
          previous?.tuples &&
          index &&
          page.items.length &&
          page.items.every((item) => index.has(item))
        ) {
          previous.objectSubset = { page, etag: encoded.body.etag };
        }
        return encoded.body;
      };
      const cached = previous?.objectSubset;
      const subset = cached && samePage(page, cached.page) ? cached : undefined;
      const etag = same?.alternateTag ?? subset?.etag;
      if (!etag) return encode();
      localSegments = segments;
      // 只拼最终投影。元组来源也能复用已复核的对象标签，但只能从卡片生成对象字节。
      const project = known
        ? (headers: Headers) =>
            privateDelta(
              page,
              false,
              known,
              headers,
              etag,
              null,
              segments ?? NO_OBJECT_BYTES,
              undefined,
            )
        : undefined;
      return new RevalidatedJson(etag, subset?.rebuild ?? encode, project);
    },
    ctx,
    undefined,
    known
      ? async (headers, body) => {
          // SWR 刷新可能已完成；边缘流与单飞旁路只能靠实际返回的强标签复用快照。
          const tag = headers.get("ETag");
          const matching = matchingPage(recent.get(db), tuples, tag);
          let page: Page;
          let segments = matching?.cards;
          if (body instanceof Uint8Array) {
            // 只有本次回源或同标签快照可省解析；无快照的单飞加入者直接读共享字节。
            page = loaded ?? matching?.page ?? JSON.parse(new TextDecoder().decode(body));
            if (localSegments) segments = localSegments;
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
          return privateDelta(page, tuples, known, headers, tag, body, segments, reuse);
        }
      : undefined,
    cacheUrl,
  );
  if (!query.cards) response.headers.append("Vary", KNOWN);
  if (tuplePath) response.headers.append("Vary", `${FORMAT}, ${CARD_DELTA}`);
  if (tuples) {
    response.headers.set(FORMAT, TUPLES);
    // 压缩、分块后 Content-Length 不代表解码长度。仅使用同标签的完整页，不读取边缘流。
    const cached = recent.get(db);
    if (
      response.body &&
      cached?.tuples &&
      cached.body.bytes.byteLength >= 64 * 1024 &&
      response.headers.get("ETag") === cached.body.etag
    ) {
      response.headers.set("X-GameWars-Feed-Bytes", String(cached.body.bytes.byteLength));
    }
  }
  return response;
}

async function privateDelta(
  page: Page,
  tuples: boolean,
  known: ReadonlyMap<string, string>,
  headers: Headers,
  tag: string | null,
  original: Uint8Array | ReadableStream | null,
  cards: CardBytes | undefined,
  transition: CardTransition | undefined,
) {
  let changed = false;
  const items: (Page["items"][number] & { filesUnchanged?: true })[] = [];
  const trimmed = cards ? new Set<Page["items"][number]>() : undefined;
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
    if (trimmed) trimmed.add(item);
    items.push(trimmed ? item : withoutFiles(item));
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
  if (cards && trimmed) {
    const bytes = encodeDeltaBytes(projected, tuples, cards, trimmed);
    // 私有增量不能沿用完整页长度；只报告本次实际拼出的字节数，不为提示重读流或重编码。
    if (tuples && bytes.length >= 2048 && bytes.length <= MAX_ENCODED_BYTES)
      headers.set("X-GameWars-Feed-Bytes", String(bytes.length));
    return new Response(bytes, { headers });
  }
  return Response.json(wirePage(projected, tuples), { headers });
}
