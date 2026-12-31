import { HttpError } from "../http";
import { pendingWholeBytes } from "./range";

// 只共享小块回填分支的字节，不跨请求交接 R2 流、Response 或鉴权结果。
export const MAX_SHARED_BYTES = 64 * 1024;
const MAX_SHARED_READS = 32;
type BlobRef = { sha256: string; size: number };
const sharedReads = new Map<
  string,
  { bucket: R2Bucket; size: number; bytes: Promise<ArrayBuffer>; ready: boolean }
>();

function sharedRead(bucket: R2Bucket, file: BlobRef) {
  const read = sharedReads.get(file.sha256);
  return read?.bucket === bucket && read.size === file.size ? read : undefined;
}

export function pendingSmallBlob(bucket: R2Bucket, file: BlobRef) {
  return sharedRead(bucket, file)?.bytes;
}

export function readySmallBlob(bucket: R2Bucket, file: BlobRef) {
  return sharedRead(bucket, file)?.ready === true;
}

// 调用方先预检回填预算；登记和占用预算之间不能 await，写缓存结束后一起释放。
export function openSmallBlob(
  bucket: R2Bucket,
  r2Key: string,
  file: BlobRef,
  partial: { length: number } | null,
  signal: AbortSignal,
) {
  if (sharedReads.size >= MAX_SHARED_READS) return;
  // 预算恢复时，已有的精确整读可为这次回填供数。仍由当前请求占用并释放读槽和回填预算。
  const pending =
    !signal.aborted &&
    (!partial || partial.length * 2 >= file.size) &&
    pendingWholeBytes(bucket, r2Key, file.size);
  const { streams, bytes } = pending
    ? { streams: undefined, bytes: pending }
    : readSmallBlob(bucket, r2Key, file, !!partial);
  const state = { bucket, size: file.size, bytes, ready: false };
  sharedReads.set(file.sha256, state);
  return { streams, bytes, state, release: () => sharedReads.delete(file.sha256) };
}

function readSmallBlob(bucket: R2Bucket, r2Key: string, file: BlobRef, partial: boolean) {
  const streams = bucket.get(r2Key).then(async (object) => {
    if (!object) throw new HttpError(404, "NOT_FOUND");
    if (object.size !== file.size) {
      await object.body.cancel();
      throw new Error("BLOB_SIZE_MISMATCH");
    }
    // 整块首请求仍流式返回。小切片本来就要回填整块，不再另读一次区间。
    if (partial) return { clientBody: null, cacheBody: object.body };
    const [clientBody, cacheBody] = object.body.tee();
    return { clientBody, cacheBody };
  });
  const bytes = streams.then(async ({ cacheBody }) => {
    const buffer = await new Response(cacheBody).arrayBuffer();
    if (buffer.byteLength !== file.size) throw new Error("BLOB_SIZE_MISMATCH");
    return buffer;
  });
  return { streams, bytes };
}
