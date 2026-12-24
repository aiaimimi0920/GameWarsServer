import { HttpError, uuid } from "../http";
import { PublicJsonBody, withPublicEdgeCache } from "../traffic/cache";
import { isNativeFirstPage } from "./feed-manifests";
import { listGameFeed } from "./records";

const KNOWN = "X-GameWars-Known-Manifests";

type Page = Awaited<ReturnType<typeof listGameFeed>>;
interface EncodedFeed {
  page: Page;
  body: PublicJsonBody;
}

// 每个 DB 最多留一份原生首屏；超大页正常返回，不常驻额外的编码副本。
const recent = new WeakMap<D1Database, EncodedFeed>();
const MAX_ENCODED_BYTES = 2 * 1024 * 1024;

function samePage(page: Page, previous: Page) {
  if (page.nextAfter !== previous.nextAfter || page.items.length !== previous.items.length)
    return false;
  return page.items.every((item, index) => {
    const old = previous.items[index];
    if (!old) return false;
    // 大清单必须来自同一份不可变文件快照。小清单每次从 D1 返回，直接连同卡片比较。
    if (item.files !== old.files) {
      return (
        (item.files?.length ?? 0) < 8 &&
        (old.files?.length ?? 0) < 8 &&
        JSON.stringify(item) === JSON.stringify(old)
      );
    }
    const { files: _files, ...card } = item;
    const { files: _previousFiles, ...previousCard } = old;
    return JSON.stringify(card) === JSON.stringify(previousCard);
  });
}

async function encodeFeed(db: D1Database, page: Page, previous?: EncodedFeed) {
  if (previous && samePage(page, previous.page)) return previous.body;
  const body = await PublicJsonBody.encode(page);
  if (recent.get(db) === previous) {
    if (body.bytes.byteLength <= MAX_ENCODED_BYTES) recent.set(db, { page, body });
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
      const page = await listGameFeed(db, url);
      if (known) loaded = page;
      return native ? encodeFeed(db, page, previous) : page;
    },
    ctx,
  );
  if (!url.searchParams.has("view")) response.headers.append("Vary", KNOWN);
  if (!known || response.status !== 200) return response;

  // SWR 后台可能已刷新。边缘返回的强标签完全匹配时，才能免解析地使用已有对象。
  const fresh = response.headers.get("X-Traffic-Cache") === "STALE" ? undefined : loaded;
  const tag = response.headers.get("ETag");
  const cached = recent.get(db);
  const available = fresh ?? (cached?.body.etag === tag ? cached.page : undefined);
  const page = available ?? (await response.json<Page>());
  if (available) await response.body?.cancel();
  const items = page.items.map((item) => {
    if (
      known.get(item.publicationId) !== item.versionId ||
      !item.files?.length ||
      item.files.length !== item.fileCount
    )
      return item;
    const { files: _files, ...card } = item;
    return { ...card, filesUnchanged: true };
  });
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  // 这是下一轮协商所需的完整页标签，不是当前增量正文的强 ETag。
  if (tag) headers.set("X-GameWars-Feed-ETag", tag);
  headers.delete("ETag");
  headers.delete("Content-Length");
  return Response.json({ ...page, items }, { headers });
}
