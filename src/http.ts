/** HTTP 输入与错误边界；不把数据库或身份库的内部错误返回给客户端。 */
export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

export function principalRef(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9:._@-]{1,200}$/.test(value)) {
    throw new HttpError(400, "INVALID_PRINCIPAL");
  }
  return value;
}

export function exactFields(body: Record<string, unknown>, fields: string[]): void {
  if (Object.keys(body).some((key) => !fields.includes(key))) {
    throw new HttpError(400, "UNKNOWN_FIELD");
  }
}

export function revision(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 2147483646) {
    throw new HttpError(400, "INVALID_REVISION");
  }
  return Number(value);
}

export async function readJson(
  request: Request,
  limit = 8192,
  tooLarge = "BODY_TOO_LARGE",
): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    throw new HttpError(415, "JSON_REQUIRED");
  }
  if (Number(request.headers.get("content-length")) > limit) {
    await request.body?.cancel();
    throw new HttpError(413, tooLarge);
  }
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "INVALID_JSON");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new HttpError(413, tooLarge);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = chunks.length === 1 && chunks[0] ? chunks[0] : new Uint8Array(size);
  if (chunks.length > 1) {
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
  }
  try {
    const body: unknown = JSON.parse(UTF8_DECODER.decode(bytes));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "INVALID_JSON");
  }
}
