function gameSandboxCsp(origin: string): string {
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${origin} 'wasm-unsafe-eval'`,
    `style-src ${origin}`,
    `img-src ${origin} data: blob:`,
    `media-src ${origin} blob:`,
    `font-src ${origin} data:`,
    `connect-src ${origin}`,
    `frame-ancestors ${origin}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

// 仅创建本次请求的头表，304 不带实体长度和区间。绝不写入共享正文的边缘缓存。
export function blobHeaders(
  url: URL,
  file: { sha256: string; content_type: string },
  etag: string,
  visibility: "public" | "preview",
): Record<string, string> {
  const headers: Record<string, string> = {
    ETag: etag,
    "X-GameWars-Content-Sha256": file.sha256,
    "Accept-Ranges": "bytes",
    "Cache-Control": visibility === "public" ? "public, no-cache" : "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
  };
  if (visibility === "preview") {
    headers["Referrer-Policy"] = "no-referrer";
    headers["X-Robots-Tag"] = "noindex, nofollow";
  }
  if (file.content_type === "text/html" || file.content_type === "image/svg+xml") {
    headers["Content-Security-Policy"] = gameSandboxCsp(url.origin);
    headers["Referrer-Policy"] = "no-referrer";
    headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=(), payment=()";
  }
  return headers;
}
