import { api, connected, logoutSession, readSession, setSession } from "./api.client.js";
import { node } from "./game-bridge.client.js";

export async function bindFeedAuthHeader({ el, setStatus, onLogout }) {
  const sessionPill = el("session-status");
  const loginForm = el("login-form");
  const logoutBtn = el("logout-btn");
  try {
    const sess = await readSession();
    if (sess.enabled && sess.principal && sess.csrf) {
      setSession(sess.csrf);
      if (sessionPill) sessionPill.textContent = `已登录：${sess.principal.slice(0, 18)}`;
      if (logoutBtn) logoutBtn.hidden = false;
    } else if (sess.enabled) {
      if (sessionPill) sessionPill.textContent = "访客模式";
      if (loginForm) loginForm.hidden = false;
    } else if (sessionPill) {
      sessionPill.textContent = "本地回环模式";
    }
  } catch {
    if (sessionPill) sessionPill.textContent = "访客模式";
  }
  logoutBtn?.addEventListener("click", async () => {
    try {
      const target = await logoutSession();
      onLogout();
      window.location.assign(target);
    } catch (err) {
      setStatus(`退出登录失败：${err.message}`, "error");
    }
  });
}

export function readShareParams() {
  const query = new URLSearchParams(window.location.search);
  const hashPart = window.location.hash.includes("?") ? window.location.hash.split("?")[1] : "";
  const hashParams = new URLSearchParams(hashPart);
  const hasPub = query.has("publication") || hashParams.has("publication");
  const hasSlice = query.has("slice") || hashParams.has("slice");
  if (!hasPub && !hasSlice) return null;
  const pub = query.get("publication") || hashParams.get("publication") || "";
  const slice = query.get("slice") || hashParams.get("slice") || "";
  const validPub = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(pub);
  const validSlice = !hasSlice || /^(?:~overview|[a-z0-9][a-z0-9-]{0,63})$/.test(slice);
  if (!validPub || !validSlice) return { invalid: true };
  return { publication: pub, slice };
}

export function createSocialCard({ status, getCurrentClip }) {
  const card = node("div", "", "gf-social-card");
  const creatorLine = node("strong", "创作者加载中…");
  const creatorBio = node("p", "", "muted");
  const actionRow = node("div", "", "gf-social-actions");

  const likeBtn = Object.assign(node("button", "♥ 喜欢 0"), { type: "button", id: "social-like" });
  const bookmarkBtn = Object.assign(node("button", "★ 收藏 0"), {
    type: "button",
    id: "social-bookmark",
  });
  const followBtn = Object.assign(node("button", "+ 关注作者"), {
    type: "button",
    id: "social-follow",
  });
  const shareBtn = Object.assign(node("button", "复制爽点链接"), {
    type: "button",
    id: "social-share",
  });
  actionRow.append(likeBtn, bookmarkBtn, followBtn, shareBtn);
  card.append(node("span", "创作者与互动", "kicker"), creatorLine, creatorBio, actionRow);

  let activePublicationId = "";
  let state = { likeCount: 0, bookmarkCount: 0, liked: false, bookmarked: false, following: false };

  function paint() {
    likeBtn.textContent = `♥ 喜欢 ${state.likeCount}`;
    likeBtn.setAttribute("aria-pressed", String(!!state.liked));
    bookmarkBtn.textContent = `★ 收藏 ${state.bookmarkCount}`;
    bookmarkBtn.setAttribute("aria-pressed", String(!!state.bookmarked));
    followBtn.textContent = state.following ? "✓ 已关注作者" : "+ 关注作者";
    followBtn.setAttribute("aria-pressed", String(!!state.following));
  }

  async function toggle(kind, currentFlag) {
    if (!activePublicationId) return;
    if (!connected()) {
      status("请先登录 NAccount 后再进行喜欢、收藏或关注。", "error");
      return;
    }
    try {
      const updated = await api(`/v1/me/games/${activePublicationId}/social/${kind}`, {
        method: "PUT",
        body: { enabled: !currentFlag },
      });
      state = { ...state, ...updated };
      paint();
    } catch (err) {
      status(`互动失败：${err.message}`, "error");
    }
  }

  likeBtn.addEventListener("click", () => void toggle("like", state.liked));
  bookmarkBtn.addEventListener("click", () => void toggle("bookmark", state.bookmarked));
  followBtn.addEventListener("click", () => void toggle("follow", state.following));

  shareBtn.addEventListener("click", async () => {
    if (!activePublicationId) return;
    const clip = getCurrentClip();
    const sliceParam = clip?.kind === "overview" ? "~overview" : clip?.sliceId || "";
    const url = new URL(window.location.origin);
    url.searchParams.set("publication", activePublicationId);
    if (sliceParam) url.searchParams.set("slice", sliceParam);
    try {
      await navigator.clipboard?.writeText(url.href);
      status(`已复制精准爽点分享链接：${url.href}`, "success");
    } catch {
      status(`分享链接：${url.href}`);
    }
  });

  async function syncPublication(publicationId) {
    activePublicationId = publicationId || "";
    if (!activePublicationId) {
      creatorLine.textContent = "暂无作品";
      creatorBio.textContent = "";
      return;
    }
    try {
      const data = connected()
        ? await api(`/v1/me/games/${activePublicationId}/social`)
        : await api(`/v1/games/feed/${activePublicationId}/social`, { publicRead: true });
      if (publicationId !== activePublicationId) return;
      creatorLine.textContent = data.creator?.displayName || "GameWars 创作者";
      creatorBio.textContent = data.creator?.bio || "独立游戏创作者";
      state = {
        likeCount: data.likeCount || 0,
        bookmarkCount: data.bookmarkCount || 0,
        liked: !!data.liked,
        bookmarked: !!data.bookmarked,
        following: !!data.following,
      };
      paint();
    } catch {
      creatorLine.textContent = "GameWars 创作者";
      creatorBio.textContent = "";
    }
  }

  return { element: card, syncPublication };
}
