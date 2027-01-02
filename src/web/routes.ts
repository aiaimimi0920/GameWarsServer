import { etagOf, ifNoneMatch, notModified } from "../traffic/cache";
import api from "./api.client.js";
import feed from "./feed.client.js";
import feedStyle from "./feed.css";
import feedSocial from "./feed-social.client.js";
import gameBridge from "./game-bridge.client.js";
import logo from "./gamewars.svg";
import feedPage from "./index.html";
import style from "./style.css";
import workspace from "./workspace.client.js";
import workspaceStyle from "./workspace.css";
import workspacePage from "./workspace.html";
import workspaceReview from "./workspace-review.client.js";

const assets: Record<string, [string, string]> = {
  "/": [feedPage, "text/html"],
  "/workspace": [workspacePage, "text/html"],
  "/gamewars.svg": [logo, "image/svg+xml"],
  "/style.css": [style, "text/css"],
  "/feed.css": [feedStyle, "text/css"],
  "/workspace.css": [workspaceStyle, "text/css"],
  "/api.client.js": [api, "text/javascript"],
  "/game-bridge.client.js": [gameBridge, "text/javascript"],
  "/feed-social.client.js": [feedSocial, "text/javascript"],
  "/feed.client.js": [feed, "text/javascript"],
  "/workspace-review.client.js": [workspaceReview, "text/javascript"],
  "/workspace.client.js": [workspace, "text/javascript"],
};

export const WEB_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self' https://auth.aiaimimi.com; frame-ancestors 'none'";

// 只按打包时固定的资源路径缓存，查询参数不能增加条目。正文和强标签共用一次 UTF-8 编码。
const encoder = new TextEncoder();
const encoded = new Map<string, { bytes: Uint8Array; etag: Promise<string> }>();

export function webCacheControl(pathname: string, versioned = false): string {
  if (pathname === "/" || pathname === "/workspace") {
    return "public, max-age=60, must-revalidate";
  }
  return versioned
    ? "public, max-age=31536000, immutable"
    : "public, max-age=300, stale-while-revalidate=86400";
}

export async function webRoutes(request: Request, url: URL): Promise<Response | null> {
  const { pathname } = url;
  const asset = assets[pathname];
  if (!asset || !["GET", "HEAD"].includes(request.method)) return null;
  let cached = encoded.get(pathname);
  if (!cached) {
    const bytes = encoder.encode(asset[0]);
    const etag = etagOf(bytes).catch((error) => {
      encoded.delete(pathname);
      throw error;
    });
    cached = { bytes, etag };
    encoded.set(pathname, cached);
  }
  const etag = await cached.etag;
  const headers = {
    "Content-Type": `${asset[1]}; charset=utf-8`,
    ETag: etag,
    "Cache-Control": webCacheControl(pathname, url.search !== "" && url.searchParams.has("v")),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Content-Security-Policy": WEB_CSP,
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };
  if (ifNoneMatch(request, etag)) return notModified(headers);
  return new Response(request.method === "HEAD" ? null : cached.bytes, { headers });
}
