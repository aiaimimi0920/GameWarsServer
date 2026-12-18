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

export function clearShareParams() {
  window.history?.replaceState?.(null, "", window.location.pathname || "/");
}

export function createFeedHeader({ setStatus, onChangeFilter, onRefresh, onExitShare }) {
  let orientation = "";
  let social = "";

  const header = node("div", "", "gf-header-strip");
  const headerCopy = node("div");
  headerCopy.append(
    node("p", "GameWars · 实机短片秒玩流", "kicker"),
    Object.assign(node("h1", "刷到爽点，第 1 秒满配开战"), { id: "store-game-feed-title" }),
    node(
      "p",
      "上下切换游戏，左右切换概览与爽点切片；点击「秒玩此爽点」零菜单直达承诺场景。",
      "muted",
    ),
  );

  const headerActions = node("div", "", "gf-header-actions");
  const orientTabs = node("div", "", "gf-segmented");
  const orientButtons = new Map();
  const socialTabs = node("div", "", "gf-segmented");
  const socialButtons = new Map();

  function syncButtons() {
    for (const [k, b] of orientButtons)
      b.setAttribute("aria-pressed", String(!social && orientation === k));
    for (const [k, b] of socialButtons) b.setAttribute("aria-pressed", String(social === k));
  }

  for (const [val, label] of [
    ["", "全部画幅"],
    ["landscape", "横屏 16:9"],
    ["portrait", "竖屏 9:16"],
  ]) {
    const btn = Object.assign(node("button", label), { type: "button" });
    btn.setAttribute("aria-pressed", String(val === ""));
    btn.addEventListener("click", () => {
      if (orientation === val && !social) return;
      social = "";
      orientation = val;
      syncButtons();
      onChangeFilter({ orientation, social });
    });
    orientButtons.set(val, btn);
    orientTabs.append(btn);
  }

  for (const [val, label] of [
    ["like", "我的喜欢"],
    ["bookmark", "我的收藏"],
    ["follow", "关注动态"],
  ]) {
    const btn = Object.assign(node("button", label), { type: "button" });
    btn.setAttribute("aria-pressed", "false");
    btn.addEventListener("click", () => {
      if (!connected()) {
        setStatus("请先登录 NAccount 后查看个人喜欢、收藏与关注作品。", "error");
        return;
      }
      social = social === val ? "" : val;
      syncButtons();
      onChangeFilter({ orientation, social });
    });
    socialButtons.set(val, btn);
    socialTabs.append(btn);
  }

  const exitShareBtn = Object.assign(node("button", "← 返回全部推荐流"), {
    type: "button",
    id: "store-game-exit-share",
    hidden: true,
  });
  exitShareBtn.addEventListener("click", () => {
    clearShareParams();
    exitShareBtn.hidden = true;
    onExitShare();
  });
  const refreshBtn = Object.assign(node("button", "刷新"), {
    type: "button",
    id: "store-game-refresh",
  });
  refreshBtn.addEventListener("click", onRefresh);

  headerActions.append(exitShareBtn, orientTabs, socialTabs, refreshBtn);
  header.append(headerCopy, headerActions);
  return {
    element: header,
    setShareActive(active) {
      exitShareBtn.hidden = !active;
    },
    clearSocial() {
      social = "";
      syncButtons();
    },
  };
}

export function bindFeedKeyboard({ isPlaying, onExitPlay, onPlaySlice, onStepGame, onStepClip }) {
  window.addEventListener?.("keydown", (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    const dialog = document.getElementById("creator-dialog");
    if (dialog?.open || dialog?.hasAttribute?.("open")) return;
    const tag = document.activeElement?.tagName || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (isPlaying()) {
      if (e.key === "Escape") {
        e.preventDefault();
        onExitPlay();
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      onStepGame(-1);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      onStepGame(1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      onStepClip(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      onStepClip(1);
    } else if (e.key === "Enter" && (!tag || tag === "BODY")) {
      e.preventDefault();
      onPlaySlice();
    }
  });
}

export function bindFeedGestures({ viewport, isPlaying, onStepGame, onStepClip }) {
  if (!viewport?.addEventListener) return;
  let touchX = 0;
  let touchY = 0;
  let tracking = false;
  let lastWheelAt = 0;

  viewport.addEventListener(
    "touchstart",
    (e) => {
      if (isPlaying() || e.touches?.length !== 1) return;
      tracking = true;
      touchX = e.touches[0].clientX;
      touchY = e.touches[0].clientY;
    },
    { passive: true },
  );

  viewport.addEventListener(
    "touchend",
    (e) => {
      if (!tracking || isPlaying() || !e.changedTouches?.length) return;
      tracking = false;
      const dx = e.changedTouches[0].clientX - touchX;
      const dy = e.changedTouches[0].clientY - touchY;
      if (Math.abs(dx) < 42 && Math.abs(dy) < 42) return;
      if (Math.abs(dy) >= Math.abs(dx)) onStepGame(dy < 0 ? 1 : -1);
      else onStepClip(dx < 0 ? 1 : -1);
    },
    { passive: true },
  );

  viewport.addEventListener(
    "wheel",
    (e) => {
      if (isPlaying()) return;
      const now = Date.now();
      if (now - lastWheelAt < 280) return;
      if (Math.abs(e.deltaY) >= 28 && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
        e.preventDefault();
        lastWheelAt = now;
        onStepGame(e.deltaY > 0 ? 1 : -1);
      } else if (Math.abs(e.deltaX) >= 28) {
        e.preventDefault();
        lastWheelAt = now;
        onStepClip(e.deltaX > 0 ? 1 : -1);
      }
    },
    { passive: false },
  );
}

function closeCreatorDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.close === "function") dialog.close();
  else dialog.removeAttribute("open");
}

export function createSocialCard({ status, getCurrentClip, onSelectPublication }) {
  const card = node("div", "", "gf-social-card");
  const creatorLine = node("strong", "创作者加载中…");
  const creatorBio = node("p", "", "muted");
  const actionRow = node("div", "", "gf-social-actions");

  const likeBtn = Object.assign(node("button", "♥ 喜欢 0"), { type: "button", id: "social-like" });
  const bookmarkBtn = Object.assign(node("button", "★ 收藏 0"), {
    type: "button",
    id: "social-bookmark",
  });
  const followBtn = Object.assign(node("button", "+ 关注作者 · 0"), {
    type: "button",
    id: "social-follow",
  });
  const creatorHomeBtn = Object.assign(node("button", "作者主页 ↗"), {
    type: "button",
    id: "social-creator-home",
  });
  const shareBtn = Object.assign(node("button", "复制爽点链接"), {
    type: "button",
    id: "social-share",
  });
  actionRow.append(likeBtn, bookmarkBtn, followBtn, creatorHomeBtn, shareBtn);
  card.append(node("span", "创作者与互动", "kicker"), creatorLine, creatorBio, actionRow);

  let activePublicationId = "";
  let socialKey = "";
  let generation = 0;
  let updating = false;
  let activeCreatorId = "";
  let state = {
    likeCount: 0,
    bookmarkCount: 0,
    followerCount: 0,
    liked: false,
    bookmarked: false,
    following: false,
  };

  const dialog = document.getElementById("creator-dialog");
  document
    .getElementById("creator-dialog-close")
    ?.addEventListener("click", () => closeCreatorDialog(dialog));

  function paint() {
    for (const button of [likeBtn, bookmarkBtn, followBtn])
      button.disabled = !activeCreatorId || updating;
    likeBtn.textContent = `♥ 喜欢 ${state.likeCount}`;
    likeBtn.setAttribute("aria-pressed", String(!!state.liked));
    bookmarkBtn.textContent = `★ 收藏 ${state.bookmarkCount}`;
    bookmarkBtn.setAttribute("aria-pressed", String(!!state.bookmarked));
    followBtn.textContent = state.following
      ? `✓ 已关注 · ${state.followerCount}`
      : `+ 关注作者 · ${state.followerCount}`;
    followBtn.setAttribute("aria-pressed", String(!!state.following));
    creatorHomeBtn.disabled = !activeCreatorId;
  }

  async function toggle(kind, currentFlag) {
    if (!activePublicationId || !activeCreatorId || updating) return;
    if (!connected()) {
      status("请先登录 NAccount 后再进行喜欢、收藏或关注。", "error");
      return;
    }
    const current = generation;
    updating = true;
    paint();
    try {
      const updated = await api(`/v1/me/games/${activePublicationId}/social/${kind}`, {
        method: "PUT",
        body: { enabled: !currentFlag },
      });
      if (current === generation) state = { ...state, ...updated };
    } catch (err) {
      if (current === generation) status(`互动失败：${err.message}`, "error");
    } finally {
      if (current === generation) {
        updating = false;
        paint();
      }
    }
  }

  likeBtn.addEventListener("click", () => void toggle("like", state.liked));
  bookmarkBtn.addEventListener("click", () => void toggle("bookmark", state.bookmarked));
  followBtn.addEventListener("click", () => void toggle("follow", state.following));

  creatorHomeBtn.addEventListener("click", async () => {
    if (!activeCreatorId || !dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    const titleEl = document.getElementById("creator-dialog-title");
    const bioEl = document.getElementById("creator-dialog-bio");
    const statsEl = document.getElementById("creator-dialog-stats");
    const worksEl = document.getElementById("creator-dialog-works");
    if (titleEl) titleEl.textContent = creatorLine.textContent;
    if (bioEl) bioEl.textContent = "正在读取作者已上架作品…";
    if (statsEl) statsEl.textContent = `粉丝 ${state.followerCount}`;
    worksEl?.replaceChildren();
    try {
      const res = await api(`/v1/games/creators/${encodeURIComponent(activeCreatorId)}`, {
        publicRead: true,
      });
      if (titleEl) titleEl.textContent = res.creator?.displayName || "GameWars 创作者";
      if (bioEl) bioEl.textContent = res.creator?.bio || "独立游戏创作者";
      const works = res.items || [];
      if (statsEl) {
        statsEl.textContent = `粉丝 ${res.creator?.followerCount ?? state.followerCount} · 上架作品 ${works.length}`;
      }
      if (worksEl) {
        worksEl.replaceChildren();
        for (const w of works) {
          const row = node("div", "", "row-card");
          row.append(
            node("strong", w.title),
            node("span", w.summary || "支持分片爽点秒玩", "muted"),
          );
          const jumpBtn = Object.assign(
            node(
              "button",
              w.publicationId === activePublicationId ? "当前正在浏览" : "立即切到此作",
              w.publicationId === activePublicationId ? "" : "primary",
            ),
            { type: "button", disabled: w.publicationId === activePublicationId },
          );
          jumpBtn.addEventListener("click", () => {
            closeCreatorDialog(dialog);
            onSelectPublication?.(w.publicationId);
          });
          row.append(jumpBtn);
          worksEl.append(row);
        }
      }
    } catch (err) {
      if (bioEl) bioEl.textContent = `加载创作者主页失败：${err.message}`;
    }
  });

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

  async function syncPublication(publicationId, force = false) {
    const nextId = publicationId || "";
    const cacheKey = `${connected() ? "auth" : "anon"}:${nextId}`;
    if (!force && nextId && cacheKey === socialKey) return;
    const current = ++generation;
    activePublicationId = nextId;
    socialKey = cacheKey;
    updating = false;
    activeCreatorId = "";
    state = { likeCount: 0, bookmarkCount: 0, followerCount: 0 };
    creatorLine.textContent = "创作者加载中…";
    creatorBio.textContent = "";
    paint();
    if (!activePublicationId) {
      creatorLine.textContent = "暂无作品";
      return;
    }
    try {
      const data = connected()
        ? await api(`/v1/me/games/${activePublicationId}/social`)
        : await api(`/v1/games/feed/${activePublicationId}/social`, { publicRead: true });
      if (current !== generation) return;
      activeCreatorId = data.creator?.id || "";
      creatorLine.textContent = data.creator?.displayName || "GameWars 创作者";
      creatorBio.textContent = data.creator?.bio || "独立游戏创作者";
      state = {
        likeCount: data.likeCount || 0,
        bookmarkCount: data.bookmarkCount || 0,
        followerCount: data.followerCount || 0,
        liked: !!data.liked,
        bookmarked: !!data.bookmarked,
        following: !!data.following,
      };
      paint();
    } catch {
      if (current !== generation) return;
      socialKey = "";
      creatorLine.textContent = "GameWars 创作者";
      creatorBio.textContent = "";
      paint();
    }
  }

  return {
    element: card,
    syncPublication,
    invalidate() {
      generation += 1;
      socialKey = "";
    },
  };
}

/**
 * 双通道有界后台预热调度器：
 * - 会话内已预热 URL 去重（上限 256 条），左右切短片零重复下载；
 * - 严格限制同时最多 2 路低优先级预取，避免抢占前景 `<video>` H.264 硬解码流；
 * - 当前卡片首跳资源预热完成后，空闲预取下一款游戏的入口 HTML 与首推短片首帧。
 */
export function createPrewarmScheduler(isPlaying) {
  const warmed = new Set();
  let timer = 0;
  let controller = null;

  function remember(url) {
    if (warmed.size >= 256) {
      const oldest = warmed.values().next().value;
      if (oldest) warmed.delete(oldest);
    }
    warmed.add(url);
  }

  function stop() {
    clearTimeout(timer);
    controller?.abort();
    controller = null;
  }

  function schedule(item, clip, nextItem) {
    stop();
    if (typeof globalThis.HTMLVideoElement === "undefined" || !item || !clip) return;
    timer = setTimeout(() => {
      if (isPlaying()) return;
      const ctrl = new AbortController();
      controller = ctrl;
      const base = `/v1/games/play/${item.publicationId}`;
      const queue = [
        item.entryUrl,
        ...(item.bootFiles || []).map((p) => `${base}/${p}`),
        ...(clip.presetUrl ? [clip.presetUrl] : []),
        ...(clip.preloadFiles || []).map((p) => `${base}/${p}`),
      ];
      if (nextItem?.entryUrl) queue.push(nextItem.entryUrl);
      const unique = [...new Set(queue)].filter((u) => u && !warmed.has(u));
      if (!unique.length) return;

      let cursor = 0;
      for (let lane = 0; lane < Math.min(2, unique.length); lane += 1) {
        void (async () => {
          while (!ctrl.signal.aborted && !isPlaying() && cursor < unique.length) {
            const url = unique[cursor];
            cursor += 1;
            try {
              const res = await fetch(url, { signal: ctrl.signal, credentials: "omit" });
              if (res.ok && res.body) {
                await res.body.pipeTo(new WritableStream(), { signal: ctrl.signal });
                if (!ctrl.signal.aborted) remember(url);
              } else await res.body?.cancel();
            } catch {
              // 切卡或进入开玩态时由 AbortController 主动熔断
            }
          }
        })();
      }
    }, 220);
  }

  return { stop, schedule };
}
