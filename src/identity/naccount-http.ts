import { HttpError } from "../http";

/** 不跟随上游重定向，不向客户端或日志暴露响应和令牌。 */
export async function providerJson(url: string, init: RequestInit = {}, timeout = 10000) {
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(
        new Headers(init.headers).has("Authorization") &&
          (response.status === 401 || response.status === 403)
          ? 401
          : 503,
        "NACCOUNT_REQUEST_REJECTED",
      );
    }
    const reader = response.body?.getReader();
    if (!reader) throw new HttpError(503, "NACCOUNT_RESPONSE_INVALID");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.length;
        if (size > 65536) throw new HttpError(503, "NACCOUNT_RESPONSE_INVALID");
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    );
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new HttpError(503, "NACCOUNT_RESPONSE_INVALID");
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "NACCOUNT_RESPONSE_INVALID");
  }
}
