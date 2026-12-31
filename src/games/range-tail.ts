import {
  exactRange,
  MIN_WARM_RANGE_BYTES,
  openWindow,
  type PrefixTail,
  trackBlobPut,
  warmLateSeek,
  wholePrefix,
} from "./range";

// 每个公开块只有一个尾段缓存键。实例间可互相覆盖，故命中必须核对相对区间及总长。
type Tail = { start: number; size: number };
const byBucket = new WeakMap<R2Bucket, Map<string, Tail>>();
const MAX_HINTS = 64;
const TAIL_LOOKUP_BUDGET_MS = 20;
const tailKey = (url: string) => `${url}/tail-v1`;

// 只比较本次探测前后的成功写入代次，不据此判 HIT。提示淘汰最多多做一次回填。
const wholeWrites = new WeakMap<R2Bucket, Map<string, { size: number }>>();

export function lastWholeWrite(bucket: R2Bucket, key: string, size: number) {
  const entry = wholeWrites.get(bucket)?.get(key);
  if (entry?.size === size) return entry;
}

function remember<T>(
  table: WeakMap<R2Bucket, Map<string, T>>,
  bucket: R2Bucket,
  key: string,
  hint: T,
) {
  let hints = table.get(bucket);
  if (!hints) {
    hints = new Map();
    table.set(bucket, hints);
  }
  hints.delete(key);
  if (hints.size >= MAX_HINTS) {
    const oldest = hints.keys().next().value;
    if (oldest !== undefined) hints.delete(oldest);
  }
  hints.set(key, hint);
}

async function writeWhole(
  bucket: R2Bucket,
  r2Key: string,
  cache: Cache,
  key: Request,
  size: number,
  response: Response,
) {
  await cache.put(key, response);
  remember(wholeWrites, bucket, r2Key, { size });
}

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

function reusableBytes(start: number, length: number, tail: Tail) {
  const keep = tail.start - start;
  return keep >= MIN_WARM_RANGE_BYTES && keep <= length && length <= 1024 * 1024 ? keep : 0;
}

function previousTail(
  bucket: R2Bucket,
  key: string,
  size: number,
  plannedStart: number,
  frontLength: number,
) {
  // 回跳越过已缓存尾段时一次覆盖整个后半段，避免倒拖时每退一窗都重写尾段。
  const halfway = Math.ceil(size / 2);
  if (plannedStart < halfway) return;
  const previous = byBucket.get(bucket)?.get(key);
  if (!previous || previous.size !== size || previous.start <= plannedStart) return;
  // 刚好从中点读时，只有前台窗能够接上旧尾段才值得拆流，否则一次顺读到末尾。
  if (plannedStart === halfway && !reusableBytes(plannedStart, frontLength, previous)) return;
  return previous;
}

export function prefixPlan(
  bucket: R2Bucket,
  key: string,
  size: number,
  range: { offset: number; length: number },
): { start: number; previous?: Tail } | undefined {
  // 精确尾窗已有独立的复用路径；回跳需向前扩读时不让前台等待无关字节。
  if (wholePrefix(size, range)) return { start: 0 };
  if (range.offset + range.length >= size || !warmLateSeek(size, range)) return;
  const previous = previousTail(bucket, key, size, range.offset, range.length);
  if (!previous) return { start: range.offset };
  if (range.offset === Math.ceil(size / 2)) return { start: range.offset, previous };
}

// 中点没有额外的前段缺口。先核对尾段，失效时仍能用一次顺读同时满足前台和回填。
export async function prepareTail(
  ctx: ExecutionContext,
  bucket: R2Bucket,
  r2Key: string,
  cache: Cache,
  key: Request,
  { size, start }: Tail,
  { offset, length }: { offset: number; length: number },
): Promise<PrefixTail | undefined> {
  const lookup = matchTail(bucket, r2Key, cache, key.url, size, {
    offset: start,
    length: size - start,
  })?.catch(() => undefined);
  if (!lookup) return;
  // 只等响应头，不等正文。慢 POP 退回单次顺读，迟到的旧流必须释放。
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), TAIL_LOOKUP_BUDGET_MS);
  });
  const suffix = await Promise.race([lookup, deadline]);
  clearTimeout(timer);
  if (suffix === null) {
    ctx.waitUntil(lookup.then((late) => late?.cancel()).catch(() => {}));
    return;
  }
  if (!suffix) return;
  return {
    cancel: () => suffix.cancel(),
    append(body) {
      // 前台只读本次 R2 窗口。缓存分支才拼接，旧尾段损坏不影响前台交付。
      const fixed = new FixedLengthStream(size - offset);
      const middle = { body, length, keep: start - offset };
      const write = appendTail(undefined, suffix, 0, size - start, fixed.writable, middle);
      ctx.waitUntil(write.catch(() => {}));
      return fixed.readable;
    },
  };
}

// 单读者的流不额外分支或缓冲，尾段也不能充当整块。
export function storeBlobSpan(
  bucket: R2Bucket,
  r2Key: string,
  cache: Cache,
  key: Request,
  { size, start }: Tail,
  contentType: string,
  body: ReadableStream | ArrayBuffer | Uint8Array,
) {
  const response = cachedBody(body, size - start, contentType);
  const put = start
    ? storeTail(bucket, r2Key, cache, key, size, start, response)
    : writeWhole(bucket, r2Key, cache, key, size, response);
  return body instanceof ArrayBuffer && body.byteLength === size - start
    ? trackBlobPut(bucket, r2Key, size, body, put)
    : put;
}

type Middle = { body: ReadableStream<Uint8Array>; length: number; keep: number };

export function streamRange(
  ctx: ExecutionContext,
  bucket: R2Bucket,
  r2Key: string,
  cache: Cache,
  key: Request,
  { size, offset, length }: { size: number; offset: number; length: number },
  contentType: string,
  plannedStart: number | "suffix",
  body: ReadableStream<Uint8Array>,
  shared?: Promise<ArrayBuffer>,
) {
  if (plannedStart === "suffix") {
    return streamTail(
      bucket,
      r2Key,
      cache,
      key,
      { size, start: offset },
      contentType,
      body,
      shared,
    );
  }
  const previous = previousTail(
    bucket,
    r2Key,
    size,
    plannedStart,
    plannedStart === offset ? length : 0,
  );
  const fill = (middle?: Middle) =>
    warmRange(ctx, bucket, r2Key, cache, key, size, contentType, plannedStart, previous, middle);
  // 前台窗触及或跨过旧尾段时，只拼入旧尾段之前的部分。慢分支最多积压 1 MiB。
  const keep = previous && plannedStart === offset ? reusableBytes(offset, length, previous) : 0;
  if (!keep) {
    return { readable: body, done: fill().catch(() => {}) };
  }
  const fixed = new FixedLengthStream(length);
  const [client, copy] = shared
    ? [
        body,
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new Uint8Array(await shared));
            controller.close();
          },
        }),
      ]
    : body.tee();
  const put = fill({ body: copy, length, keep }).finally(() => {
    // 旧缓存失效或缺口读取出错时，拼接可能还没有接管副本。
    if (!copy.locked) return copy.cancel();
  });
  return {
    readable: fixed.readable,
    done: Promise.allSettled([client.pipeTo(fixed.writable), put]),
  };
}

async function warmRange(
  ctx: ExecutionContext,
  bucket: R2Bucket,
  r2Key: string,
  cache: Cache,
  key: Request,
  size: number,
  contentType: string,
  plannedStart: number,
  previous: Tail | undefined,
  middle?: Middle,
) {
  const start = previous ? Math.ceil(size / 2) : plannedStart;
  const length = size - start;
  // 包括探测期间预算刚恢复的小块。整块回填共用在途窗口名额，单读者仍直接交付原流。
  if (!start) {
    const opening = openWindow(ctx, bucket, r2Key, size, null);
    if (opening) {
      const result = await opening;
      // 后台回填没有前台消费者。若跟随者已在校验副本，放弃闲置分支并只缓存完整副本。
      const body =
        "shared" in result
          ? (await Promise.all([result.shared, result.body.cancel()]))[0]
          : result.body;
      await storeBlobSpan(bucket, r2Key, cache, key, { size, start: 0 }, contentType, body);
      return;
    }
  }
  if (previous) {
    // 同键可能已被别的实例覆盖。只有总长和响应头仍匹配时才拼接，否则按原计划回填。
    let suffixStart = previous.start;
    let suffix = await matchTail(bucket, r2Key, cache, key.url, size, {
      offset: previous.start,
      length: size - previous.start,
    });
    if (!suffix && middle && start === plannedStart) {
      // 提示过期时，前台已覆盖中点开始的整窗，只补它之后的字节。
      suffixStart = start + middle.length;
      suffix = await readGap(bucket, r2Key, size, suffixStart, size - suffixStart);
      if (!suffix) return;
      middle = { ...middle, keep: middle.length };
    }
    if (suffix) {
      const gap = suffixStart - start - (middle?.keep ?? 0);
      let prefix: ReadableStream<Uint8Array> | undefined;
      if (gap) {
        try {
          prefix = await readGap(bucket, r2Key, size, start, gap);
        } catch (error) {
          await suffix.cancel();
          throw error;
        }
        if (!prefix) return suffix.cancel();
      }
      const fixed = new FixedLengthStream(length);
      const write = appendTail(prefix, suffix, gap, size - suffixStart, fixed.writable, middle);
      const put = storeTail(
        bucket,
        r2Key,
        cache,
        key,
        size,
        start,
        cachedBody(fixed.readable, length, contentType),
      );
      await Promise.allSettled([write, put]);
      return;
    }
  }
  const object = start
    ? await bucket.get(r2Key, { range: { offset: start, length } })
    : await bucket.get(r2Key);
  if (!object) return;
  if (start ? !exactRange(object, size, { offset: start, length }) : object.size !== size) {
    await object.body.cancel();
    return;
  }
  const response = cachedBody(object.body, length, contentType);
  if (!start) {
    await writeWhole(bucket, r2Key, cache, key, size, response);
    byBucket.get(bucket)?.delete(r2Key);
    return;
  }
  await storeTail(bucket, r2Key, cache, key, size, start, response);
}

async function readGap(
  bucket: R2Bucket,
  key: string,
  size: number,
  offset: number,
  length: number,
) {
  const object = await bucket.get(key, { range: { offset, length } });
  if (!object) return;
  if (exactRange(object, size, { offset, length })) return object.body;
  await object.body.cancel();
}

// 各段独立限长，不能让截短的缺口被过长的旧缓存补齐。始终按下游背压传送，不物化整段。
function exactSegment(body: ReadableStream<Uint8Array>, remaining: number, keep = remaining) {
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        remaining -= chunk.byteLength;
        if (remaining < 0) throw new Error("BLOB_SIZE_MISMATCH");
        // 即便后面的字节与旧尾段重叠，也要消费并验证整窗，不能让短读进入缓存。
        if (keep > 0) {
          controller.enqueue(keep >= chunk.byteLength ? chunk : chunk.subarray(0, keep));
          keep -= chunk.byteLength;
        }
      },
      flush() {
        if (remaining) throw new Error("BLOB_SIZE_MISMATCH");
      },
    }),
  );
}

async function appendTail(
  prefix: ReadableStream<Uint8Array> | undefined,
  suffix: ReadableStream<Uint8Array>,
  gap: number,
  suffixLength: number,
  output: WritableStream<Uint8Array>,
  middle?: Middle,
) {
  try {
    if (prefix) await exactSegment(prefix, gap).pipeTo(output, { preventClose: true });
    if (middle)
      await exactSegment(middle.body, middle.length, middle.keep).pipeTo(output, {
        preventClose: true,
      });
  } catch (error) {
    await suffix.cancel();
    throw error;
  }
  await exactSegment(suffix, suffixLength).pipeTo(output);
}

// 已为并发跟随者建立副本时，直接用校验过的副本回填，不给原流再开第三路。
function streamTail(
  bucket: R2Bucket,
  r2Key: string,
  cache: Cache,
  key: Request,
  { size, start }: Tail,
  contentType: string,
  body: ReadableStream<Uint8Array>,
  shared?: Promise<ArrayBuffer>,
) {
  const length = size - start;
  const fixed = new FixedLengthStream(length);
  const [client, source] = shared ? ([body, shared] as const) : body.tee();
  const put = Promise.resolve(source).then((copy) =>
    storeBlobSpan(bucket, r2Key, cache, key, { size, start }, contentType, copy),
  );
  return {
    readable: fixed.readable,
    done: Promise.allSettled([client.pipeTo(fixed.writable), put]),
  };
}

async function storeTail(
  bucket: R2Bucket,
  r2Key: string,
  cache: Cache,
  key: Request,
  size: number,
  start: number,
  response: Response,
) {
  try {
    await cache.put(new Request(tailKey(key.url)), response);
  } finally {
    // 缓存实现可能在读正文前就拒绝写入；不能让未消费的分支拖住客户端取消。
    if (!response.bodyUsed && response.body && !response.body.locked) await response.body.cancel();
  }
  // 只在写入成功后记录定位信息，不跨请求保存正文或授权。
  remember(byBucket, bucket, r2Key, { start, size });
}

export function matchTail(
  bucket: R2Bucket,
  r2Key: string,
  cache: Cache,
  url: string,
  size: number,
  range: { offset: number; length: number },
) {
  const hints = byBucket.get(bucket);
  const tail = hints?.get(r2Key);
  if (!tail || tail.size !== size || range.offset < tail.start) return;
  const start = range.offset - tail.start;
  const end = start + range.length - 1;
  const length = size - tail.start;
  // 完整尾窗就是此缓存键的全部正文，无需边缘节点支持 Range。子窗仍须精确匹配 206。
  const whole = start === 0 && range.length === length;
  const lookup = new Request(
    tailKey(url),
    whole ? undefined : { headers: { Range: `bytes=${start}-${end}` } },
  );
  return cache.match(lookup).then(async (hit) => {
    if (
      hit?.body &&
      hit.status === (whole ? 200 : 206) &&
      hit.headers.get("Content-Range") === (whole ? null : `bytes ${start}-${end}/${length}`) &&
      hit.headers.get("Content-Length") === String(range.length)
    )
      return hit.body;
    // 同键可能已被另一实例改写。不能让旧查找清掉刚写入的新提示。
    if (hints?.get(r2Key) === tail) hints.delete(r2Key);
    await hit?.body?.cancel();
  });
}
