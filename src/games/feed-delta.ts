import { HttpError, uuid } from "../http";
import { type PublicJsonBody, withPublicEdgeCache } from "../traffic/cache";
import { cardTemplates, type NativeCards, nativeCards } from "./feed-cards";
import {
  type CardBytes,
  encodeNativePage,
  encodePageBytes,
  largeCard,
  type Page,
} from "./feed-encoding";
import { isNativeFirstPage } from "./feed-manifests";
import { listGameFeed } from "./records";

const KNOWN = "X-GameWars-Known-Manifests";

interface EncodedFeed {
  page: Page;
  body: PublicJsonBody;
  cards: CardBytes | undefined;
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

async function encodeFeed(
  db: D1Database,
  page: Page,
  inputs: NativeCards["inputs"],
  previous?: EncodedFeed,
) {
  if (previous && samePage(page, previous.page)) return previous.body;
  const { body, cards } = await encodeNativePage(page, previous?.cards);
  if (recent.get(db) === previous) {
    if (body.bytes.byteLength <= MAX_ENCODED_BYTES)
      recent.set(db, { page, body, inputs, cards, templates: cardTemplates(inputs) });
    else recent.delete(db);
  }
  return body;
}

function parseKnown(raw: string) {
  // 每对 UUID 加 ':'，对之间用 ',' 分隔；不允许未限定的变体键进入缓存。
  if (raw.length > 20 * 74 - 1) throw new HttpError(400, "INVALID_MANIFEST_HINT");
  const known = new Map<string, string>();
  for (const pair of raw.split(",")) {
    const [publication, version] = pair.split(":");
    if (
      pair.length !== 73 ||
      !publication ||
      !version ||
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
  // 缓存和单飞只处理标准完整页；304 不读正文，增量结果不参与共享缓存。
  let loaded: Page | undefined;
  const response = await withPublicEdgeCache(
    request,
    ttl,
    async () => {
      const native = isNativeFirstPage(url);
      const previous = native ? recent.get(db) : undefined;
      // 客户端提示不作命中依据；可见性、顺序、游标和所有卡片字段都以本次查询为准。
      const cards = native ? nativeCards(previous) : undefined;
      const page = await listGameFeed(db, url, cards);
      if (known) loaded = page;
      return cards ? encodeFeed(db, page, cards.inputs, previous) : page;
    },
    ctx,
    undefined,
    known
      ? async (headers, body) => {
          // SWR 刷新可能已完成；边缘流与单飞旁路只能靠实际返回的强标签复用快照。
          const tag = headers.get("ETag");
          const cached = recent.get(db);
          const matching = cached?.body.etag === tag ? cached : undefined;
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
          return privateDelta(page, known, headers, tag, body, matching?.cards);
        }
      : undefined,
  );
  if (!url.searchParams.has("view")) response.headers.append("Vary", KNOWN);
  return response;
}

async function privateDelta(
  page: Page,
  known: Map<string, string>,
  headers: Headers,
  tag: string | null,
  original: Uint8Array | ReadableStream | null,
  cards: CardBytes | undefined,
) {
  let changed = false;
  const items = page.items.map((item) => {
    if (
      known.get(item.publicationId) !== item.versionId ||
      !item.files?.length ||
      item.files.length !== item.fileCount
    )
      return item;
    changed = true;
    const { files: _files, ...card } = item;
    return { ...card, filesUnchanged: true };
  });
  headers.set("Cache-Control", "private, no-store");
  // 这是下一轮协商所需的完整页标签，不是当前增量正文的强 ETag。
  if (tag) headers.set("X-GameWars-Feed-ETag", tag);
  headers.delete("ETag");
  headers.delete("Content-Length");
  // 客户端提示全部失效时，正文与本次完整页相同，不再编码上万条文件记录。
  if (!changed && original) return new Response(original, { headers });
  if (original && !(original instanceof Uint8Array)) await original.cancel();
  // 只借用未裁剪的公开卡字节；请求专属的组合不写回索引或缓存。
  if (cards && items.some(largeCard)) {
    return new Response(encodePageBytes({ ...page, items }, cards), { headers });
  }
  return Response.json({ ...page, items }, { headers });
}
