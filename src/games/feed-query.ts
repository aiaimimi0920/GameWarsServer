import { HttpError, uuid } from "../http";

export function cardsRequested(url: URL) {
  const view = url.searchParams.get("view");
  if (view !== null && view !== "cards") throw new HttpError(400, "INVALID_QUERY");
  return view === "cards";
}

const feedKeys = new Set(["limit", "after", "orientation", "q", "view"]);

export function parseFeedQuery(url: URL) {
  for (const key of url.searchParams.keys()) {
    if (!feedKeys.has(key) || url.searchParams.getAll(key).length !== 1) {
      throw new HttpError(400, "INVALID_QUERY");
    }
  }
  const cards = cardsRequested(url);
  const rawLimit = url.searchParams.get("limit") ?? "10";
  if (!/^[1-9][0-9]?$/.test(rawLimit) || Number(rawLimit) > 30) {
    throw new HttpError(400, "INVALID_PAGE");
  }
  const limit = Number(rawLimit);
  const after = url.searchParams.get("after") ?? "";
  if (after && !uuid.test(after)) throw new HttpError(400, "INVALID_PAGE");
  const orientation = url.searchParams.get("orientation") ?? "";
  if (orientation && !["portrait", "landscape", "adaptive"].includes(orientation)) {
    throw new HttpError(400, "INVALID_GAME_ORIENTATION");
  }
  const q = (url.searchParams.get("q") ?? "").trim();
  if (q.length > 100) throw new HttpError(400, "INVALID_QUERY");
  return { limit, cards, orientation, q, after };
}
