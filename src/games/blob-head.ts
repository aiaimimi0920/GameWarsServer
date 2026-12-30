import { HttpError } from "../http";

type HeadResult = "HIT" | undefined;
type BlobRef = { sha256: string; size: number };
type HeadFlight = {
  bucket: R2Bucket;
  cache: Cache | null;
  size: number;
  result: Promise<HeadResult>;
};
const pending = new Map<string, HeadFlight>();
const MAX_PENDING_HEADS = 32;

export function blobCacheRequest(sha256: string) {
  return new Request(`https://edge-blob.gamewars.internal/${sha256}`, { method: "GET" });
}

// HEAD 和 GET 使用相同的校验，不能把忽略 Range 的完整响应当作切片。
export function matchedBlobBody(hit: Response | undefined, length: number, range: string | null) {
  if (
    hit?.status === (range ? 206 : 200) &&
    hit.headers.get("Content-Range") === range &&
    hit.headers.get("Content-Length") === String(length)
  ) {
    return hit.body;
  }
  return null;
}

async function probe(
  bucket: R2Bucket,
  key: string,
  file: BlobRef,
  cache: Cache | null,
): Promise<HeadResult> {
  if (cache) {
    const hit = await cache.match(blobCacheRequest(file.sha256));
    const valid = matchedBlobBody(hit, file.size, null);
    if (hit?.body) await hit.body.cancel();
    if (valid) return "HIT";
  }
  if (!(await bucket.head(key))) throw new HttpError(404, "NOT_FOUND");
}

// 仅合并已完成发布校验的并发探测，不保留正负结果，也不跨请求传递流或响应头。
export function probeBlobHead(
  bucket: R2Bucket,
  key: string,
  file: BlobRef,
  cache: Cache | null,
  ctx?: ExecutionContext,
) {
  const current = ctx && pending.get(key);
  if (current?.bucket === bucket && current.cache === cache && current.size === file.size) {
    return current.result;
  }
  const result = probe(bucket, key, file, cache);
  if (ctx && !current && pending.size < MAX_PENDING_HEADS) {
    pending.set(key, { bucket, cache, size: file.size, result });
    const release = () => {
      pending.delete(key);
    };
    // 发起者断开时仍由其上下文完成探测。错误通过 result 交给每个请求处理。
    ctx.waitUntil(result.then(release, release));
  }
  return result;
}
