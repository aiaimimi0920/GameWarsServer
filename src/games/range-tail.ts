import { openWindow, SMALL_BLOB_BYTES } from "./range";
import { MAX_SHARED_BYTES } from "./small-blob";

// 每个公开块只有一个尾段缓存键。实例间可互相覆盖，故命中必须核对相对区间及总长。
type Tail = { start: number; size: number };
const byBucket = new WeakMap<R2Bucket, Map<string, Tail>>();
const MAX_HINTS = 64;
const tailKey = (key: Request) => `${key.url}/tail-v1`;

export function cachedBody(
  body: ReadableStream | ArrayBuffer | Uint8Array,
  size: number,
  contentType: string,
) {
  return new Response(body, {
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(size),
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

export async function warmRange(
  ctx: ExecutionContext,
  bucket: R2Bucket,
  r2Key: string,
  cache: Cache,
  key: Request,
  size: number,
  contentType: string,
  start: number,
) {
  const length = size - start;
  // 中等块回填也登记在同一张在途表里。没有跟随者时仍将原流直接交给缓存。
  if (!start && size > MAX_SHARED_BYTES && size <= SMALL_BLOB_BYTES) {
    const opening = openWindow(ctx, bucket, r2Key, size, null);
    if (opening) {
      await cache.put(key, cachedBody((await opening).body, size, contentType));
      return;
    }
  }
  const object = start
    ? await bucket.get(r2Key, { range: { offset: start, length } })
    : await bucket.get(r2Key);
  if (!object) return;
  const span = object.range;
  if (
    object.size !== size ||
    (start && (!span || !("offset" in span) || span.offset !== start || span.length !== length))
  ) {
    await object.body.cancel();
    return;
  }
  const response = cachedBody(object.body, length, contentType);
  if (!start) {
    await cache.put(key, response);
    byBucket.get(bucket)?.delete(r2Key);
    return;
  }
  await cache.put(new Request(tailKey(key)), response);
  // 只在写入成功后记录定位信息，不跨请求保存正文或授权。
  let hints = byBucket.get(bucket);
  if (!hints) {
    hints = new Map();
    byBucket.set(bucket, hints);
  }
  hints.delete(r2Key);
  if (hints.size >= MAX_HINTS) {
    const oldest = hints.keys().next().value;
    if (oldest !== undefined) hints.delete(oldest);
  }
  hints.set(r2Key, { start, size });
}

export function matchTail(
  bucket: R2Bucket,
  r2Key: string,
  cache: Cache,
  key: Request,
  size: number,
  range: { offset: number; length: number },
) {
  const hints = byBucket.get(bucket);
  const tail = hints?.get(r2Key);
  if (!tail || tail.size !== size || range.offset < tail.start) return;
  const start = range.offset - tail.start;
  const end = start + range.length - 1;
  const lookup = new Request(tailKey(key), { headers: { Range: `bytes=${start}-${end}` } });
  return cache.match(lookup).then(async (hit) => {
    if (
      hit?.body &&
      hit.status === 206 &&
      hit.headers.get("Content-Range") === `bytes ${start}-${end}/${size - tail.start}` &&
      hit.headers.get("Content-Length") === String(range.length)
    )
      return hit.body;
    // 同键可能已被另一实例改写。不能让旧查找清掉刚写入的新提示。
    if (hints?.get(r2Key) === tail) hints.delete(r2Key);
    await hit?.body?.cancel();
  });
}
