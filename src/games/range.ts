import { HttpError } from "../http";

// 只合并大文件的短探测。不能把 R2 流交给其他请求，也不保留完成后的结果。
const pendingProbes = new Map<string, Opening>();
const MAX_PROBES = 32;
export const MIN_WARM_RANGE_BYTES = 16 * 1024;
export const SMALL_BLOB_BYTES = 256 * 1024;

type WindowRange = { offset: number; length: number };

// 只记录公开块的读取进度，不保存正文、请求或授权。跨桶、跨内容及不相邻的区间不能累加。
type Progress = { start: number; end: number; size: number; until: number };
const progressByBucket = new WeakMap<R2Bucket, Map<string, Progress>>();
const MAX_PROGRESS = 64;
const MAX_GAP_MS = 2000;

// null 不回填，0 回填整块，正偏移只回填尚未读取的连续尾段。
export function warmRangeOffset(bucket: R2Bucket, key: string, size: number, range: WindowRange) {
  if (size <= SMALL_BLOB_BYTES) return 0;
  if (range.length < MIN_WARM_RANGE_BYTES) return null;
  let recent = progressByBucket.get(bucket);
  const previous = recent?.get(key);
  if (previous) recent?.delete(key);
  if (
    range.offset === 0 ||
    size <= 1024 * 1024 ||
    range.length >= SMALL_BLOB_BYTES ||
    range.length * 16 >= size
  )
    return 0;

  // 稀疏小窗按需读取。仅在连续覆盖 1/4 且仍有至少半块未播放时，才值得额外回填。
  const end = range.offset + range.length;
  if (end > size / 2) return null;
  const now = Date.now();
  const start =
    previous && previous.size === size && previous.end === range.offset && previous.until > now
      ? previous.start
      : range.offset;
  if (end - start >= size / 4) return end;
  if (start > size / 4) return null;
  if (!recent) {
    recent = new Map();
    progressByBucket.set(bucket, recent);
  }
  if (recent.size >= MAX_PROGRESS) {
    const oldest = recent.keys().next().value;
    if (oldest !== undefined) recent.delete(oldest);
  }
  recent.set(key, { start, end, size, until: now + MAX_GAP_MS });
  return null;
}

type Opening = WindowRange & {
  bucket: R2Bucket;
  key: string;
  size: number;
  join: () => Promise<ArrayBuffer>;
};

// 只复用完全覆盖的窗口，不扩读；过小的跳读不能等一个大窗口收完才返回。
function covers(pending: Opening, range: WindowRange) {
  return (
    pending.length <= 2 * range.length &&
    pending.offset <= range.offset &&
    range.offset + range.length <= pending.offset + pending.length
  );
}

function joinWindow(pending: Opening, range: WindowRange) {
  const bytes = pending.join();
  if (pending.length === range.length) return bytes;
  // 传递只读视图到各自的 Response，避免对每个子区间再做一次 ArrayBuffer.slice。
  return bytes.then((data) => new Uint8Array(data, range.offset - pending.offset, range.length));
}

const openingPrefixes = new Map<string, Opening>();

export function joinPrefix(bucket: R2Bucket, key: string, size: number, range: WindowRange) {
  const pending = openingPrefixes.get(key);
  if (pending?.bucket === bucket && pending.size === size && covers(pending, range)) {
    return joinWindow(pending, range);
  }
}

export function openPrefix(
  bucket: R2Bucket,
  key: string,
  size: number,
  length: number,
  signal: AbortSignal,
) {
  let followers: Promise<ArrayBuffer> | undefined;
  const opened = bucket.get(key).then(async (full) => {
    if (!full) throw new HttpError(404, "NOT_FOUND");
    if (full.size !== size) {
      await full.body.cancel();
      throw new Error("BLOB_SIZE_MISMATCH");
    }
    // 无等待者时在分流前同步关闭加入窗口；否则已创建的副本可供同批请求继续加入。
    if (!followers) openingPrefixes.delete(key);
    const [clientBody, cacheBody] = signal.aborted ? [full.body] : full.body.tee();
    return { ...streamPrefix(clientBody, length, followers !== undefined), cacheBody };
  });
  const flight = {
    bucket,
    key,
    offset: 0,
    size,
    length,
    join() {
      followers ??= opened.then(({ bytes }) => {
        if (!bytes) throw new Error("PREFIX_NOT_SHARED");
        return bytes;
      });
      return followers;
    },
  };
  openingPrefixes.set(key, flight);
  return opened.finally(() => openingPrefixes.delete(key));
}

// 对外仍是定长 206。只终止客户端分支，回填分支继续消费同一次 R2 GET 的尾部。
function streamPrefix(body: ReadableStream<Uint8Array>, length: number, shared: boolean) {
  const fixed = new FixedLengthStream(length);
  let remaining = length;
  const prefix = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, output) {
      const part = chunk.subarray(0, remaining);
      remaining -= part.byteLength;
      if (part.byteLength) output.enqueue(part);
      if (!remaining) output.terminate();
    },
    flush() {
      if (remaining) throw new Error("BLOB_SIZE_MISMATCH");
    },
  });
  const bounded = body.pipeThrough(prefix);
  // 只在有等待者时复制截断后的首窗，不因首个客户端暂停或取消而阻塞其他请求。
  const [first, copy] = shared ? bounded.tee() : [bounded];
  const bytes = copy && new Response(copy).arrayBuffer();
  const done = first.pipeTo(fixed.writable);
  return { readable: fixed.readable, done, bytes };
}

async function exactBody(bucket: R2Bucket, key: string, size: number, range: WindowRange | null) {
  const object = await (range ? bucket.get(key, { range }) : bucket.get(key));
  if (!object) throw new HttpError(404, "NOT_FOUND");
  if (object.size !== size) {
    await object.body.cancel();
    throw new Error("BLOB_SIZE_MISMATCH");
  }
  return object.body;
}

async function readExact(body: ReadableStream<Uint8Array>, length: number) {
  // 即使底层忽略了 Range，内存也只按请求长度分配。
  const data = new Uint8Array(length);
  const reader = body.getReader();
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (used + value.byteLength > data.length) {
        // tee 的另一侧可能尚未开始消费，不能等待两个分支都结束才报错。
        void reader.cancel().catch(() => {});
        throw new Error("BLOB_SIZE_MISMATCH");
      }
      data.set(value, used);
      used += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (used !== data.length) throw new Error("BLOB_SIZE_MISMATCH");
  return data.buffer;
}

export function sharedProbe(
  ctx: ExecutionContext,
  bucket: R2Bucket,
  key: string,
  size: number,
  range: { offset: number; length: number },
) {
  if (range.length >= MIN_WARM_RANGE_BYTES) return;
  const id = `${key}:${size}:${range.offset}:${range.length}`;
  const pending = pendingProbes.get(id) ?? coveringWindow(pendingProbes, bucket, key, size, range);
  if (pending) return pending.bucket === bucket ? joinWindow(pending, range) : undefined;
  // 跨过 16 KiB 分类边界也能复用在途窗口。小于半个最小窗口的探测不查大流表。
  if (range.length * 2 >= MIN_WARM_RANGE_BYTES) {
    const prefix = joinPrefix(bucket, key, size, range);
    if (prefix) return prefix;
    const seek = coveringWindow(pendingWindows, bucket, key, size, range);
    if (seek) return joinWindow(seek, range);
  }
  if (pendingProbes.size >= MAX_PROBES) return;
  const bytes = exactBody(bucket, key, size, range)
    .then((body) => readExact(body, range.length))
    .finally(() => pendingProbes.delete(id));
  pendingProbes.set(id, { bucket, key, size, ...range, join: () => bytes });
  // 发起者断开时也让其他等待者读完。错误由每个请求 await bytes 时正常传回。
  ctx.waitUntil(bytes.catch(() => {}));
  return bytes;
}

// 大文件续窗与中等整块共用预算，最多 16 个 256 KiB 副本。
const pendingWindows = new Map<string, Opening>();
const MAX_WINDOWS = 16;
// 只查询在途窗口，不额外扩大任何请求的读取范围。
function coveringWindow(
  windows: Map<string, Opening>,
  bucket: R2Bucket,
  key: string,
  size: number,
  range: WindowRange,
) {
  let best: Opening | undefined;
  for (const candidate of windows.values()) {
    if (
      candidate.bucket === bucket &&
      candidate.key === key &&
      candidate.size === size &&
      (!best || candidate.length < best.length) &&
      covers(candidate, range)
    )
      best = candidate;
  }
  return best;
}

export function openWindow(
  ctx: ExecutionContext,
  bucket: R2Bucket,
  key: string,
  size: number,
  partial: WindowRange | null,
) {
  if (partial && (!partial.offset || size <= SMALL_BLOB_BYTES)) return;
  const range = partial ?? { offset: 0, length: size };
  if (range.length < MIN_WARM_RANGE_BYTES || range.length > SMALL_BLOB_BYTES) return;
  const id = `${key}:${size}:${range.offset}:${range.length}`;
  const pending =
    pendingWindows.get(id) ?? (partial && coveringWindow(pendingWindows, bucket, key, size, range));
  if (pending) {
    if (pending.bucket !== bucket) return;
    return joinWindow(pending, range).then((body) => ({ body }));
  }
  if (pendingWindows.size >= MAX_WINDOWS) return;
  let followers: Promise<ArrayBuffer> | undefined;
  const opened = exactBody(bucket, key, size, partial)
    .then((body) => {
      // 单读者不分流、不缓冲；只有响应头尚未到达时出现竞争，才在发起请求中读副本。
      if (!followers) {
        pendingWindows.delete(id);
        return { body };
      }
      const [first, copy] = body.tee();
      const bytes = readExact(copy, range.length).finally(() => pendingWindows.delete(id));
      ctx.waitUntil(bytes.catch(() => {}));
      return { body: first, bytes };
    })
    .catch((error) => {
      pendingWindows.delete(id);
      throw error;
    });
  pendingWindows.set(id, {
    bucket,
    key,
    size,
    ...range,
    join() {
      followers ??= opened.then((result) => {
        if (!result.bytes) throw new Error("RANGE_NOT_SHARED");
        return result.bytes;
      });
      return followers;
    },
  });
  return opened;
}

/** 单 Range、有限 header 和安全整数；多 Range 不建立 multipart/放大响应。 */
export function downloadRange(request: Request, size: number, etag: string) {
  const value = request.headers.get("range");
  if (!value || request.method === "HEAD") return null;
  const ifRange = request.headers.get("if-range");
  if (ifRange !== null && ifRange !== `"${etag}"`) return null;
  const match = value.length <= 128 ? /^bytes=(\d*)-(\d*)$/.exec(value) : null;
  if (!match || (!match[1] && !match[2])) throw new HttpError(416, "INVALID_RANGE");
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last))
    throw new HttpError(416, "INVALID_RANGE");
  const offset = match[1] ? first : Math.max(0, size - last);
  const end = match[1] ? (match[2] ? Math.min(last, size - 1) : size - 1) : size - 1;
  if (offset >= size || end < offset || (!match[1] && last === 0))
    throw new HttpError(416, "INVALID_RANGE");
  return { offset, length: end - offset + 1 };
}
