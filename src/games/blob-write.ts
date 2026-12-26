import { HttpError } from "../http";

function exactInput(size: number): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;
  let tail: Uint8Array | undefined;
  return new TransformStream({
    transform(chunk, output) {
      if (!chunk.byteLength) return;
      seen += chunk.byteLength;
      if (seen > size) throw new HttpError(400, "BLOB_SIZE_MISMATCH");
      if (seen === size) {
        tail = chunk.slice(-1);
        if (chunk.byteLength > 1) output.enqueue(chunk.subarray(0, -1));
      } else {
        output.enqueue(chunk);
      }
    },
    flush(output) {
      if (seen !== size || !tail) throw new HttpError(400, "BLOB_SIZE_MISMATCH");
      output.enqueue(tail);
    },
  });
}

// 返回是否由本请求写入。并发竞争失败不代表已有可用对象，必须先核对胜方长度。
export async function writeGameBlob(
  bucket: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array>,
  file: { size: number; sha256: string; content_type: string },
): Promise<boolean> {
  const fixed = new FixedLengthStream(file.size);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  const piped = body
    .pipeThrough(exactInput(file.size))
    .pipeTo(fixed.writable, { signal: controller.signal })
    .then(
      () => true,
      () => false,
    );
  let stored: R2Object | null = null;
  try {
    try {
      stored = await bucket.put(key, fixed.readable, {
        onlyIf: new Headers({ "If-None-Match": "*" }),
        sha256: file.sha256,
        httpMetadata: { contentType: file.content_type },
      });
    } catch {
      throw new HttpError(400, "BLOB_CHECKSUM_OR_SIZE_MISMATCH");
    }
    if (!stored) {
      const winner = await bucket.head(key);
      if (winner?.size !== file.size) throw new HttpError(409, "BLOB_STORAGE_MISMATCH");
      return false;
    }
    if (!(await piped)) {
      await bucket.delete(key).catch(() => {});
      throw new HttpError(400, "BLOB_STREAM_INCOMPLETE");
    }
    return true;
  } finally {
    clearTimeout(timer);
    controller.abort();
    // 条件写可能未消费正文；解除反压后再等管道退出。
    if (!stored && !fixed.readable.locked) await fixed.readable.cancel().catch(() => {});
    await piped;
  }
}
