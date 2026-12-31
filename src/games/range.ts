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

function meetsWarmThreshold(size: number, length: number) {
  return length >= SMALL_BLOB_BYTES || length * 16 >= size;
}

// 只折叠本就要整块回填的近起点续读。前台至多跳过 1 KiB，不让稀疏小探测扩大回源。
export function wholePrefix(size: number, range: WindowRange) {
  return (
    range.offset === 0 ||
    (range.offset <= 1024 && (size <= 1024 * 1024 || meetsWarmThreshold(size, range.length)))
  );
}

export function warmLateSeek(size: number, range: WindowRange) {
  return size > 1024 * 1024 && range.offset >= size / 2 && meetsWarmThreshold(size, range.length);
}

function warmSuffix(size: number, range: WindowRange) {
  return range.offset + range.length === size && warmLateSeek(size, range);
}

export function exactRange(object: R2ObjectBody, size: number, range: WindowRange) {
  const span = object.range;
  return (
    object.size === size &&
    span &&
    "offset" in span &&
    span.offset === range.offset &&
    span.length === range.length
  );
}

// null 不回填，0 回填整块，正偏移另取连续尾段，suffix 直接复用本次尾窗。
export function warmRangePlan(bucket: R2Bucket, key: string, size: number, range: WindowRange) {
  if (size <= SMALL_BLOB_BYTES) return 0;
  if (range.length < MIN_WARM_RANGE_BYTES) return null;
  let recent = progressByBucket.get(bucket);
  const previous = recent?.get(key);
  if (previous) recent?.delete(key);
  const end = range.offset + range.length;
  if (warmSuffix(size, range)) return "suffix";
  if (range.offset === 0 || size <= 1024 * 1024) return 0;
  // 后半段大幅跳读只回填从本窗开始的尾段，保留重播命中；前半段仍回填整块。
  if (meetsWarmThreshold(size, range.length)) return range.offset >= size / 2 ? range.offset : 0;

  // 稀疏小窗按需读取。仅在连续覆盖 1/4 且仍有至少半块未播放时，才值得额外回填。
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
  if (range.length > SMALL_BLOB_BYTES) return;
  const pending = openingPrefixes.get(key);
  if (pending?.bucket === bucket && pending.size === size && covers(pending, range)) {
    return joinWindow(pending, range);
  }
}

export type PrefixTail = {
  append: (front: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>;
  cancel: () => Promise<void>;
};

export function openPrefix(
  ctx: ExecutionContext,
  bucket: R2Bucket,
  key: string,
  size: number,
  { offset, length }: WindowRange,
  start: number,
  signal: AbortSignal,
  prepared?: Promise<PrefixTail | undefined>,
) {
  let followers: Promise<ArrayBuffer> | undefined;
  // 跳读从请求起点取到末尾，前台仅截取首窗。尾段不能登记为整块读取。
  const tail = start ? { offset: start, length: size - start } : null;
  if (offset) progressByBucket.get(bucket)?.delete(key);
  // 首窗可以发起整读，但不能加入一个要等到尾段的整读。双槽流不参与局部跳读。
  const windows = size > SMALL_BLOB_BYTES ? pendingWideWholes : pendingWindows;
  const id = !tail && size <= 2 * SMALL_BLOB_BYTES ? `${key}:${size}:0:${size}` : undefined;
  const opening =
    id && !windows.has(id) ? startWindow(ctx, bucket, key, size, null, id, windows) : undefined;
  let suffix: PrefixTail | undefined;
  const source =
    opening ??
    (async () => {
      // 在登记可共享的首窗后才等待尾段查找，跟随者不用另开回源。
      if (prepared) suffix = await prepared;
      try {
        const body = await exactBody(bucket, key, size, suffix ? { offset, length } : tail);
        return { body, shared: undefined };
      } catch (error) {
        await suffix?.cancel();
        throw error;
      }
    })();
  // 大首窗只能流式截断，不能登记跟随者，否则会将整个首窗读入 ArrayBuffer。
  const shareable = length <= SMALL_BLOB_BYTES;
  const opened = source.then(({ body, shared }) => {
    // 整读跟随者已有定长副本时直接用于缓存，避免第三条流及未校验的回填。
    const [clientBody, cacheBody] = signal.aborted || shared ? [body] : body.tee();
    const prefix = streamPrefix(clientBody, offset - start, length, followers !== undefined);
    // 没有副本就立即关闭加入窗口。已有副本只共享到首窗收完，不等整块回填。
    if (prefix.bytes) prefix.bytes = prefix.bytes.finally(() => openingPrefixes.delete(key));
    else if (shareable) openingPrefixes.delete(key);
    if (suffix && !cacheBody) ctx.waitUntil(suffix.cancel());
    const fill = suffix && cacheBody ? suffix.append(cacheBody) : (shared ?? cacheBody);
    return { ...prefix, cacheBody: signal.aborted ? undefined : fill };
  });
  if (!shareable) return opened;
  const flight = {
    bucket,
    key,
    offset,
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
  return opened.catch((error) => {
    openingPrefixes.delete(key);
    throw error;
  });
}

// 对外仍是定长 206。只终止客户端分支，回填分支继续消费同一次 R2 GET 的尾部。
function streamPrefix(
  body: ReadableStream<Uint8Array>,
  skip: number,
  length: number,
  shared: boolean,
) {
  const fixed = new FixedLengthStream(length);
  let remaining = length;
  const prefix = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, output) {
      if (skip) {
        const n = Math.min(skip, chunk.byteLength);
        skip -= n;
        if (n === chunk.byteLength) return;
        chunk = chunk.subarray(n);
      }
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
  // 可拼入尾段缓存的窗口在分流前核实绝对位置，不能只检查副本长度。
  const valid =
    range && warmLateSeek(size, range) ? exactRange(object, size, range) : object.size === size;
  if (!valid) {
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

// 查缓存前只加入已打开的读，避免慢 MISS 返回时原流已交付。未命中后仍需再次检查。
export function joinPendingRead(
  bucket: R2Bucket,
  key: string,
  size: number,
  range: WindowRange | null,
) {
  if (!range) return pendingWholeBytes(bucket, key, size);
  // 中等文件的短探测也走精确窗口；只有更大文件的短探测使用独立探测表。
  if (size > SMALL_BLOB_BYTES && range.length < MIN_WARM_RANGE_BYTES) {
    const probe = sharedProbe(bucket, key, size, range);
    // 8–16 KiB 探测没有同类读时，仍可能被两倍以内的首窗或续窗覆盖。
    if (probe || range.length * 2 < MIN_WARM_RANGE_BYTES) return probe;
  }
  if (range.length > SMALL_BLOB_BYTES) return;
  // 大首窗占用回填时，较短的零偏移请求也会开启精确窗口，不能因慢 MISS 错过它。
  if (pendingWindows.size) {
    const pending = coveringWindow(pendingWindows, bucket, key, size, range);
    // 局部读不能在查缓存前加入整读，命中或首窗可能比整读更早交付。
    if (pending && pending.length < size) return joinWindow(pending, range);
  }
  // 中等块的首窗可以短至一个字节。大块的小探测已在上方返回，覆盖和两倍限制由 joinPrefix 核验。
  if (openingPrefixes.size) return joinPrefix(bucket, key, size, range);
}

// 仅在缓存未命中后传入 ctx，复查在途读后才可开新探测。
export function sharedProbe(
  bucket: R2Bucket,
  key: string,
  size: number,
  range: WindowRange,
  ctx?: ExecutionContext,
) {
  if (range.length >= MIN_WARM_RANGE_BYTES || (!ctx && !pendingProbes.size)) return;
  const id = `${key}:${size}:${range.offset}:${range.length}`;
  const pending = pendingProbes.get(id) ?? coveringWindow(pendingProbes, bucket, key, size, range);
  if (pending) return pending.bucket === bucket ? joinWindow(pending, range) : undefined;
  if (!ctx) return;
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

// 共用 16 个 256 KiB 名额。双槽整读单独索引，不参与子区间查找，避免跳读等整块。
const pendingWindows = new Map<string, Opening>();
const pendingWideWholes = new Map<string, Opening>();
const MAX_WINDOW_SLOTS = 16;

// 已校验的整块或尾段只借用空闲读槽。按副本长度计费，另记原文件总长以区分尾段。
type PendingPut = { bucket: R2Bucket; size: number; bytes: ArrayBuffer; slots: number };
const putting = new Map<string, PendingPut>();
let putSlots = 0;

function releasePut(key: string) {
  const entry = putting.get(key);
  if (!entry) return;
  putSlots -= entry.slots;
  putting.delete(key);
}

function reserveWindow(slots: number) {
  const free = MAX_WINDOW_SLOTS - pendingWindows.size - 2 * pendingWideWholes.size;
  if (slots > free) return false;
  if (putSlots + slots <= free) return true;
  for (const key of putting.keys()) {
    releasePut(key);
    if (putSlots + slots <= free) break;
  }
  return true;
}

export function pendingBlobPut(
  bucket: R2Bucket,
  key: string,
  size: number,
  range: WindowRange | null,
) {
  if (!putSlots) return;
  const entry = putting.get(key);
  if (entry?.bucket !== bucket || entry.size !== size) return;
  const start = size - entry.bytes.byteLength;
  if (!range) return start === 0 ? entry.bytes : undefined;
  if (range.offset < start || range.offset + range.length > size) return;
  return new Uint8Array(entry.bytes, range.offset - start, range.length);
}

export function trackBlobPut(
  bucket: R2Bucket,
  key: string,
  size: number,
  bytes: ArrayBuffer,
  put: Promise<void>,
) {
  const slots = Math.ceil(bytes.byteLength / SMALL_BLOB_BYTES);
  // 同键回填独占到 put 结束，即使提前让位，也不会误删另一批次。
  if (!slots || slots > 2 || !reserveWindow(slots)) return put;
  putting.set(key, { bucket, size, bytes, slots });
  putSlots += slots;
  return put.finally(() => releasePut(key));
}

function wholeWindow(bucket: R2Bucket, key: string, size: number) {
  const windows = size > SMALL_BLOB_BYTES ? pendingWideWholes : pendingWindows;
  if (!windows.size || size > 2 * SMALL_BLOB_BYTES) return;
  const pending = windows.get(`${key}:${size}:0:${size}`);
  if (pending?.bucket === bucket) return pending;
}

// 仅查询，不调用 join，避免短探测让整读分流或等到尾段。
export function hasPendingWhole(bucket: R2Bucket, key: string, size: number) {
  return !!wholeWindow(bucket, key, size);
}

// 仅交接已校验长度的字节，不转交原流，也不为查询新开窗口。
export function pendingWholeBytes(bucket: R2Bucket, key: string, size: number) {
  return wholeWindow(bucket, key, size)?.join();
}

// 中等文件的整块与局部请求可能交错到达。只加入已开始的整块，短探测仍独立读取。
export function joinWhole(bucket: R2Bucket, key: string, size: number, range: WindowRange) {
  if (size > SMALL_BLOB_BYTES || range.length * 2 < size) return;
  const pending = wholeWindow(bucket, key, size);
  if (pending && covers(pending, range)) {
    // 同时被首窗和整读覆盖时，首窗收完就能交付，不必等尾段。
    return joinPrefix(bucket, key, size, range) ?? joinWindow(pending, range);
  }
}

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
  // 首窗优先走整块回填；不能发起或加入回填时，偏移 0 的精确读取也能彼此合并。
  if (partial && size > SMALL_BLOB_BYTES && partial.length < MIN_WARM_RANGE_BYTES) return;
  const range = partial ?? { offset: 0, length: size };
  const wide = range.length > SMALL_BLOB_BYTES;
  if (wide && (partial || size > 2 * SMALL_BLOB_BYTES)) return;
  const windows = wide ? pendingWideWholes : pendingWindows;
  const id = `${key}:${size}:${range.offset}:${range.length}`;
  const pending =
    windows.get(id) ?? (partial && coveringWindow(pendingWindows, bucket, key, size, range));
  if (pending) {
    if (pending.bucket !== bucket) return;
    return joinWindow(pending, range).then((body) => ({ body }));
  }
  return startWindow(ctx, bucket, key, size, partial, id, windows);
}

function startWindow(
  ctx: ExecutionContext,
  bucket: R2Bucket,
  key: string,
  size: number,
  partial: WindowRange | null,
  id: string,
  windows: Map<string, Opening>,
) {
  const slots = windows === pendingWideWholes ? 2 : 1;
  if (!reserveWindow(slots)) return;
  const range = partial ?? { offset: 0, length: size };
  let followers: Promise<ArrayBuffer> | undefined;
  const opened = exactBody(bucket, key, size, partial)
    .then((body) => {
      // 单读者不分流、不缓冲；只有响应头尚未到达时出现竞争，才在发起请求中读副本。
      if (!followers) {
        windows.delete(id);
        return { body };
      }
      const [first, copy] = body.tee();
      const bytes = readExact(copy, range.length).finally(() => windows.delete(id));
      ctx.waitUntil(bytes.catch(() => {}));
      return { body: first, shared: bytes };
    })
    .catch((error) => {
      windows.delete(id);
      throw error;
    });
  windows.set(id, {
    bucket,
    key,
    size,
    ...range,
    join() {
      followers ??= opened.then((result) => {
        if (!result.shared) throw new Error("RANGE_NOT_SHARED");
        return result.shared;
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
