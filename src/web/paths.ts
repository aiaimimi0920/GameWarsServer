/** 11 个公开静态前端入口白名单，供路由与流量护栏共用。 */
export const WEB_ASSET_PATHS = new Set([
  "/",
  "/workspace",
  "/gamewars.svg",
  "/style.css",
  "/feed.css",
  "/workspace.css",
  "/api.client.js",
  "/game-bridge.client.js",
  "/feed-social.client.js",
  "/feed.client.js",
  "/workspace-review.client.js",
  "/workspace.client.js",
]);

export function isWebAssetPath(pathname: string): boolean {
  return WEB_ASSET_PATHS.has(pathname);
}
