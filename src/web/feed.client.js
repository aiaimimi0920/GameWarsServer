import { api, createPrewarmScheduler, fetchFeedCard } from "./api.client.js";
import {
  bindFeedAuthHeader,
  bindFeedGestures,
  bindFeedKeyboard,
  createFeedHeader,
  createSocialCard,
  readShareParams,
} from "./feed-social.client.js";
import {
  attachGameWarsHostBridge,
  buildClipDeck,
  createClipDeckCache,
  createFeedRailView,
  formatBytes,
  node,
} from "./game-bridge.client.js";

const el = (id) => document.getElementById(id);

function setStatus(message, tone = "info") {
  const banner = el("status-banner");
  if (!banner) return;
  banner.textContent = message;
  banner.dataset.tone = tone;
}

function btn(text, className = "", id = "") {
  const b = Object.assign(node("button", text, className), { type: "button" });
  if (id) b.id = id;
  return b;
}

function bootFeed() {
  const root = el("game-feed");
  let items = [];
  let nextAfter = null;
  let orientationFilter = "";
  let socialFilter = "";
  let searchQuery = "";
  let gameIndex = 0;
  let clipIndex = 0;
  let playing = false;
  let activeMode = "slice";
  let capsuleExpanded = false;
  let activeIframe = null;
  let renderedItem = null;
  let renderedLoadoutKey = "";
  let pageController = null;
  let workController = null;
  let appending = false;
  const prewarm = createPrewarmScheduler(
    () => playing || document.hidden || typeof globalThis.HTMLVideoElement === "undefined",
  );
  const getClipDeck = createClipDeckCache();
  const currentItem = () => items[gameIndex] || null;
  const currentClip = () => {
    const item = currentItem();
    if (!item) return null;
    const clips = getClipDeck(item);
    return clips[clipIndex] || clips[0] || null;
  };

  const feedHeader = createFeedHeader({
    setStatus,
    onChangeFilter({ orientation, social }) {
      orientationFilter = orientation;
      socialFilter = social;
      void loadFeed();
    },
    onRefresh: () => void loadFeed(true),
    onExitShare: () => void loadFeed(true),
  });

  const emptyBox = Object.assign(node("div", "", "store-empty"), {
    id: "store-game-empty",
    hidden: true,
  });
  emptyBox.append(
    node("h3", "当前暂无符合条件的分片秒玩游戏"),
    node(
      "p",
      "创作者可前往工作台（/workspace）上传含 gamewars.game.json 的分片游戏包并经并排审核上架。",
      "muted",
    ),
  );

  const deck = node("div", "", "gf-deck");
  // 首张卡片就绪前不展示无法响应点击的开玩按钮。
  deck.hidden = true;
  const viewport = Object.assign(node("div", "", "gf-viewport"), { id: "store-game-viewport" });
  const video = Object.assign(document.createElement("video"), {
    className: "gf-video",
    id: "store-game-video",
    muted: true,
    loop: true,
    playsInline: true,
    autoplay: true,
    preload: "auto",
  });
  const iframeHost = Object.assign(node("div", "", "gf-iframe-host"), { hidden: true });
  const overlay = node("div", "", "gf-feed-overlay");
  const topBar = node("div", "", "gf-top-bar");
  const clipPills = node("div", "", "gf-clip-pills");
  const counterBadge = node("span", "0 / 0", "gf-counter-badge");
  topBar.append(clipPills, counterBadge);

  const bottomBar = node("div", "", "gf-bottom-bar");
  const loadoutBox = node("div", "", "gf-loadout-box");
  const ctaRow = node("div", "", "gf-cta-row");
  const ctaLeft = node("div", "", "toolbar");
  const playSliceBtn = btn("▶ 秒玩此爽点", "gf-play-btn", "store-game-play-slice");
  const playFullBtn = btn("从头完整玩", "", "store-game-play-full");
  ctaLeft.append(playSliceBtn, playFullBtn);

  const clipStepBar = node("div", "", "toolbar");
  const prevClipBtn = btn("← 上一段");
  const nextClipBtn = btn("下一段 →");
  clipStepBar.append(prevClipBtn, nextClipBtn);
  ctaRow.append(ctaLeft, clipStepBar);
  bottomBar.append(loadoutBox, ctaRow);
  overlay.append(topBar, bottomBar);

  const capsule = Object.assign(node("div", "", "gf-edge-capsule"), {
    id: "store-game-capsule",
    hidden: true,
  });
  const capToggleBtn = btn("‹ 退回游戏流", "", "store-game-exit");
  const capNextBtn = btn("下一款 ↓");
  const capFullBtn = btn("从头完整玩");
  const capFoldBtn = btn("⋯");
  capsule.append(capToggleBtn, capNextBtn, capFullBtn, capFoldBtn);
  viewport.append(video, overlay, iframeHost, capsule);

  const railView = createFeedRailView();
  const socialCard = createSocialCard({
    status: setStatus,
    getCurrentClip: currentClip,
    onSelectPublication: async (pubId) => {
      cancelWork();
      if (playing) return;
      let idx = items.findIndex((it) => it.publicationId === pubId);
      if (idx < 0) {
        workController = new AbortController();
        const { signal } = workController;
        try {
          const work = await fetchFeedCard(pubId, signal);
          if (signal.aborted || playing) return;
          items = [work, ...items];
          idx = 0;
        } catch (err) {
          if (!signal.aborted) setStatus(`切换作品失败：${err.message}`, "error");
          return;
        } finally {
          if (workController?.signal === signal) workController = null;
        }
      }
      destroyActiveGame();
      gameIndex = idx;
      clipIndex = items[idx]?.overviewClip ? 1 : 0;
      paintCurrentCard();
    },
  });

  const railNav = node("div", "", "gf-nav-cluster");
  const prevGameBtn = btn("↑ 上一款");
  const nextGameBtn = btn("↓ 下一款");
  railNav.append(prevGameBtn, nextGameBtn);
  railView.mount(socialCard.element, railNav);
  deck.append(viewport, railView.rail);
  if (root) root.append(feedHeader.element, emptyBox, deck);

  const bridge = attachGameWarsHostBridge({
    getSession() {
      const item = currentItem();
      const clip = currentClip();
      if (!playing || !activeIframe || !item || !clip) return null;
      return {
        iframe: activeIframe,
        gameId: item.gameId,
        mode: activeMode,
        sliceId: clip.sliceId,
        title: clip.title,
        loadoutTags: clip.loadoutTags,
        presetPath: clip.presetPath,
        presetUrl: clip.presetUrl,
        allowCloudSave: true,
      };
    },
    onReady() {
      const item = currentItem();
      if (viewport.dataset) viewport.dataset.ready = "true";
      releaseVideo();
      activeIframe?.focus?.();
      if (item) setStatus(`《${item.title}》首帧已就绪（0 黑屏切换）。`, "success");
    },
    onSaveSynced(slot, rev) {
      railView.saveHint.textContent = `云存档槽「${slot}」已同步（rev ${rev}）。`;
    },
  });

  function releaseVideo() {
    if (!video.getAttribute("src")) return;
    video.pause();
    video.removeAttribute("src");
    video.load();
  }

  // 作者作品详情可能比下一次切卡或开玩更晚返回，不能打断新的游戏会话。
  function cancelWork() {
    workController?.abort();
    workController = null;
  }

  function destroyActiveGame() {
    cancelWork();
    playing = false;
    capsuleExpanded = false;
    if (viewport.dataset) {
      delete viewport.dataset.playing;
      delete viewport.dataset.ready;
    }
    capsule.hidden = true;
    iframeHost.hidden = true;
    bridge.resetSession();
    activeIframe?.setAttribute("src", "about:blank");
    iframeHost.replaceChildren();
    activeIframe = null;
  }

  function paintCurrentCard() {
    const item = currentItem();
    if (!item) {
      renderedItem = null;
      renderedLoadoutKey = "";
      railView.reset();
      socialCard.invalidate();
      destroyActiveGame();
      prewarm.stop();
      releaseVideo();
      deck.hidden = true;
      emptyBox.hidden = false;
      return;
    }
    deck.hidden = false;
    emptyBox.hidden = true;
    const clips = getClipDeck(item);
    if (clipIndex >= clips.length) clipIndex = 0;
    const clip = clips[clipIndex];
    if (viewport.dataset) viewport.dataset.orientation = item.orientation || "landscape";
    counterBadge.textContent = `游戏 ${gameIndex + 1}/${items.length} · 片段 ${clipIndex + 1}/${clips.length}`;

    if (renderedItem !== item) {
      renderedItem = item;
      clipPills.replaceChildren();
      for (const [idx, c] of clips.entries()) {
        const pill = node(
          "button",
          c.kind === "overview" ? "概览短片" : `爽点 ${c.ordinal} · ${c.title}`,
          "gf-clip-pill",
        );
        pill.type = "button";
        pill.addEventListener("click", () => {
          if (playing || idx === clipIndex) return;
          cancelWork();
          clipIndex = idx;
          paintCurrentCard();
        });
        clipPills.append(pill);
      }
    }
    for (const [idx, pill] of Array.from(clipPills.children).entries()) {
      pill.setAttribute("aria-pressed", String(idx === clipIndex));
    }

    const loadoutKey = `${clip.kind}:${clip.loadoutTags.join("\0")}`;
    if (loadoutKey !== renderedLoadoutKey) {
      renderedLoadoutKey = loadoutKey;
      loadoutBox.replaceChildren(
        node("span", clip.kind === "overview" ? "首推爽点直达" : "进入即得", "gf-loadout-kicker"),
      );
      for (const tag of clip.loadoutTags) loadoutBox.append(node("span", tag, "gf-loadout-tag"));
    }

    playSliceBtn.textContent =
      clip.kind === "overview"
        ? "▶ 秒玩首推爽点"
        : `▶ 秒玩此爽点（${formatBytes(clip.preloadBytes)}）`;
    prevClipBtn.disabled = clipIndex === 0;
    nextClipBtn.disabled = clipIndex + 1 >= clips.length;
    prevGameBtn.disabled = gameIndex === 0;
    nextGameBtn.disabled = gameIndex + 1 >= items.length && !nextAfter;

    railView.paint(item, clip);
    if (!playing && !document.hidden) {
      void socialCard.syncPublication(item.publicationId);
      if (video.getAttribute?.("src") !== clip.clipUrl) video.setAttribute("src", clip.clipUrl);
      video.play?.().catch(() => {});
      prewarm.schedule(item, clip, items[gameIndex + 1] || null);
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      prewarm.stop();
      releaseVideo();
    } else if (!playing && currentItem()) paintCurrentCard();
  });

  function launchGame(mode) {
    const item = currentItem();
    const clip = currentClip();
    if (!item || !clip) return;
    prewarm.stop();
    // 首帧就绪前保留短片最后一帧作为底图，但不再继续播放。
    video.pause();
    destroyActiveGame();
    playing = true;
    activeMode = mode;
    capsuleExpanded = true;
    capNextBtn.hidden = false;
    capFullBtn.hidden = false;
    if (viewport.dataset) viewport.dataset.playing = "true";
    capsule.hidden = false;
    iframeHost.hidden = false;

    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("allow", "autoplay; fullscreen; gamepad");
    iframe.setAttribute("title", `${item.title} 运行沙箱`);
    const sep = item.entryUrl.includes("?") ? "&" : "?";
    iframe.setAttribute(
      "src",
      `${item.entryUrl}${sep}mode=${encodeURIComponent(mode)}&slice=${encodeURIComponent(clip.sliceId)}`,
    );
    activeIframe = iframe;
    iframeHost.replaceChildren(iframe);
    bridge.prepareLaunch();
  }

  capFoldBtn.addEventListener("click", () => {
    capsuleExpanded = !capsuleExpanded;
    capNextBtn.hidden = !capsuleExpanded;
    capFullBtn.hidden = !capsuleExpanded;
  });
  capToggleBtn.addEventListener("click", () => {
    destroyActiveGame();
    paintCurrentCard();
  });
  capNextBtn.addEventListener("click", () => {
    const previous = currentItem();
    const current = pageController;
    destroyActiveGame();
    // 最后一款或翻页失败时也需恢复当前短片，不能留下已释放的播放器。
    void stepGame(1).then(() => {
      if (!playing && current === pageController && previous === currentItem()) paintCurrentCard();
    });
  });
  capFullBtn.addEventListener("click", () => launchGame("full"));
  playSliceBtn.addEventListener("click", () => launchGame("slice"));
  playFullBtn.addEventListener("click", () => launchGame("full"));
  function stepClip(delta) {
    const item = currentItem();
    if (playing || !item) return;
    const target = clipIndex + delta;
    if (target >= 0 && target < getClipDeck(item).length) {
      cancelWork();
      clipIndex = target;
      paintCurrentCard();
    }
  }
  prevClipBtn.addEventListener("click", () => stepClip(-1));
  nextClipBtn.addEventListener("click", () => stepClip(1));
  bindFeedKeyboard({
    isPlaying: () => playing,
    onExitPlay: () => {
      destroyActiveGame();
      paintCurrentCard();
    },
    onPlaySlice: () => launchGame("slice"),
    onStepGame: (d) => void stepGame(d),
    onStepClip: stepClip,
  });
  bindFeedGestures({
    viewport,
    isPlaying: () => playing,
    onStepGame: (d) => void stepGame(d),
    onStepClip: stepClip,
  });

  async function stepGame(delta) {
    const target = gameIndex + delta;
    if (target < 0) return;
    cancelWork();
    if (target >= items.length && nextAfter) {
      if (appending) return;
      const current = pageController;
      appending = true;
      try {
        await fetchCardPage(nextAfter);
        if (current !== pageController || playing) return;
        if (target !== gameIndex + delta || target >= items.length) {
          paintCurrentCard();
          return;
        }
      } catch (err) {
        if (!current.signal.aborted) setStatus(`加载下一页失败：${err.message}`, "error");
        return;
      } finally {
        if (current === pageController) appending = false;
      }
    }
    if (target < items.length) {
      destroyActiveGame();
      gameIndex = target;
      clipIndex = items[gameIndex]?.overviewClip ? 1 : 0;
      paintCurrentCard();
    }
  }

  prevGameBtn.addEventListener("click", () => void stepGame(-1));
  nextGameBtn.addEventListener("click", () => void stepGame(1));

  async function fetchCardPage(after = "", reload = false) {
    const personal = !!socialFilter;
    const endpoint = personal ? "/v1/me/game-social" : "/v1/games/feed";
    const params = new URLSearchParams(personal ? { kind: socialFilter } : { limit: "10" });
    params.set("view", "cards");
    if (!personal && orientationFilter) params.set("orientation", orientationFilter);
    if (!personal && searchQuery) params.set("q", searchQuery);
    if (after) params.set("after", after);
    const { signal } = pageController;
    const page = await api(`${endpoint}?${params}`, { publicRead: !personal, reload, signal });
    if (signal.aborted) return;
    const valid = (page.items || []).filter(
      (entry) => Array.isArray(entry?.climaxSlices) && entry.climaxSlices.length > 0,
    );
    nextAfter = page.nextAfter || null;
    if (after) {
      items.push(...valid);
    } else {
      items = valid;
      gameIndex = 0;
      clipIndex = items[0]?.overviewClip ? 1 : 0;
    }
    // 追加页由 stepGame 一次性切到目标卡，避免先播放并预热即将离开的旧卡。
    if (!after) paintCurrentCard();
    if (personal) {
      setStatus(`已加载 ${items.length} 款个人互动游戏。`);
      return;
    }
    setStatus(
      items.length
        ? `GameWars 游戏流已就绪（共 ${items.length} 款分片秒玩游戏）。`
        : "当前暂无已上架的分片秒玩游戏。",
    );
  }

  async function loadFeed(reload = false) {
    pageController?.abort();
    pageController = new AbortController();
    const { signal } = pageController;
    appending = false;
    prewarm.stop();
    destroyActiveGame();
    try {
      const share = readShareParams();
      feedHeader.setShareActive(!!share && !share.invalid);
      if (share) {
        if (share.invalid) throw new Error("游戏分享链接格式无效");
        const shared = await fetchFeedCard(share.publication, signal, reload);
        if (signal.aborted) return;
        const idx = buildClipDeck(shared).findIndex((clip) =>
          share.slice === "~overview"
            ? clip.kind === "overview"
            : clip.kind === "slice" && clip.sliceId === (share.slice || shared.defaultSliceId),
        );
        if (idx < 0) throw new Error("该分享爽点片段已不可用");
        items = [shared];
        nextAfter = null;
        gameIndex = 0;
        clipIndex = idx;
        paintCurrentCard();
        setStatus("已打开分享的爽点片段，点击即可秒玩。", "success");
        return;
      }
      await fetchCardPage("", reload);
    } catch (err) {
      if (signal.aborted) return;
      items = [];
      nextAfter = null;
      paintCurrentCard();
      setStatus(`加载失败：${err.message}`, "error");
    }
  }

  el("feed-search-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    searchQuery = (el("feed-query")?.value || "").trim();
    socialFilter = "";
    feedHeader.clearSocial();
    void loadFeed(true);
  });

  return {
    loadFeed,
    syncAuthState() {
      const item = currentItem();
      if (!item) return;
      railView.syncSaveHint();
      if (!document.hidden) void socialCard.syncPublication(item.publicationId);
    },
    resetIdentity() {
      destroyActiveGame();
      bridge.clearSaves();
      socialCard.invalidate();
      railView.reset(true);
      paintCurrentCard();
    },
  };
}

async function initAuthAndBoot() {
  const feed = bootFeed();
  // 首屏认证会话与公开信息流并行启动：不再把 /v1/games/feed 串行卡在 /auth/session 之后。
  const authReady = bindFeedAuthHeader({
    el,
    setStatus,
    onLogout: () => feed.resetIdentity(),
  });
  await Promise.all([feed.loadFeed(), authReady]);
  feed.syncAuthState();
}

void initAuthAndBoot();
