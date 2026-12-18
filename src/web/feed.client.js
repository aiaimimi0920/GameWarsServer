import { api, connected } from "./api.client.js";
import {
  bindFeedAuthHeader,
  bindFeedGestures,
  bindFeedKeyboard,
  createFeedHeader,
  createPrewarmScheduler,
  createSocialCard,
  readShareParams,
} from "./feed-social.client.js";
import {
  attachGameWarsHostBridge,
  buildClipDeck,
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
  let pageController = null;
  let appending = false;
  const prewarm = createPrewarmScheduler(() => playing);
  const clipDeckCache = new WeakMap();
  const getClipDeck = (item) => {
    let deckList = clipDeckCache.get(item);
    if (!deckList) {
      deckList = buildClipDeck(item);
      clipDeckCache.set(item, deckList);
    }
    return deckList;
  };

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
  const playSliceBtn = Object.assign(node("button", "▶ 秒玩此爽点", "gf-play-btn"), {
    type: "button",
    id: "store-game-play-slice",
  });
  const playFullBtn = Object.assign(node("button", "从头完整玩"), {
    type: "button",
    id: "store-game-play-full",
  });
  ctaLeft.append(playSliceBtn, playFullBtn);

  const clipStepBar = node("div", "", "toolbar");
  const prevClipBtn = Object.assign(node("button", "← 上一段"), { type: "button" });
  const nextClipBtn = Object.assign(node("button", "下一段 →"), { type: "button" });
  clipStepBar.append(prevClipBtn, nextClipBtn);
  ctaRow.append(ctaLeft, clipStepBar);
  bottomBar.append(loadoutBox, ctaRow);
  overlay.append(topBar, bottomBar);

  const capsule = Object.assign(node("div", "", "gf-edge-capsule"), {
    id: "store-game-capsule",
    hidden: true,
  });
  const capToggleBtn = Object.assign(node("button", "‹ 退回游戏流"), {
    type: "button",
    id: "store-game-exit",
  });
  const capNextBtn = Object.assign(node("button", "下一款 ↓"), { type: "button" });
  const capFullBtn = Object.assign(node("button", "从头完整玩"), { type: "button" });
  const capFoldBtn = Object.assign(node("button", "⋯"), { type: "button" });
  capsule.append(capToggleBtn, capNextBtn, capFullBtn, capFoldBtn);
  viewport.append(video, overlay, iframeHost, capsule);

  const rail = node("aside", "", "gf-rail");
  const railTop = node("div");
  const railTitle = Object.assign(node("h2", ""), { id: "store-game-title" });
  const railSummary = node("p", "", "muted");
  const metaGrid = node("div", "", "gf-meta-grid");
  const saveHint = Object.assign(node("p", "", "muted"), { id: "store-game-save-status" });
  const socialCard = createSocialCard({
    status: setStatus,
    getCurrentClip: currentClip,
    onSelectPublication: async (pubId) => {
      const idx = items.findIndex((it) => it.publicationId === pubId);
      if (idx >= 0) {
        destroyActiveGame();
        gameIndex = idx;
        clipIndex = items[idx]?.overviewClip ? 1 : 0;
        paintCurrentCard();
        return;
      }
      try {
        const work = await api(`/v1/games/feed/${encodeURIComponent(pubId)}`, { publicRead: true });
        destroyActiveGame();
        items = [work, ...items];
        gameIndex = 0;
        clipIndex = work.overviewClip ? 1 : 0;
        paintCurrentCard();
      } catch (err) {
        setStatus(`切换作品失败：${err.message}`, "error");
      }
    },
  });
  railTop.append(
    node("p", "当前游戏档案", "kicker"),
    railTitle,
    railSummary,
    metaGrid,
    saveHint,
    socialCard.element,
  );

  const railNav = node("div", "", "gf-nav-cluster");
  const prevGameBtn = Object.assign(node("button", "↑ 上一款"), { type: "button" });
  const nextGameBtn = Object.assign(node("button", "↓ 下一款"), { type: "button" });
  railNav.append(prevGameBtn, nextGameBtn);
  rail.append(railTop, railNav);
  deck.append(viewport, rail);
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
      video.pause?.();
      activeIframe?.focus?.();
      if (item) setStatus(`《${item.title}》首帧已就绪（0 黑屏切换）。`, "success");
    },
    onSaveSynced(slot, rev) {
      saveHint.textContent = `云存档槽「${slot}」已同步（rev ${rev}）。`;
    },
  });

  function destroyActiveGame() {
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
      socialCard.invalidate();
      destroyActiveGame();
      prewarm.stop();
      video.pause?.();
      video.removeAttribute?.("src");
      video.load?.();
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
          clipIndex = idx;
          paintCurrentCard();
        });
        clipPills.append(pill);
      }
    }
    for (const [idx, pill] of Array.from(clipPills.children).entries()) {
      pill.setAttribute("aria-pressed", String(idx === clipIndex));
    }

    loadoutBox.replaceChildren(
      node("span", clip.kind === "overview" ? "首推爽点直达" : "进入即得", "gf-loadout-kicker"),
    );
    for (const tag of clip.loadoutTags) loadoutBox.append(node("span", tag, "gf-loadout-tag"));

    playSliceBtn.textContent =
      clip.kind === "overview"
        ? "▶ 秒玩首推爽点"
        : `▶ 秒玩此爽点（${formatBytes(clip.preloadBytes)}）`;
    prevClipBtn.disabled = clipIndex === 0;
    nextClipBtn.disabled = clipIndex + 1 >= clips.length;
    prevGameBtn.disabled = gameIndex === 0;
    nextGameBtn.disabled = gameIndex + 1 >= items.length && !nextAfter;

    railTitle.textContent = item.title;
    railSummary.textContent = item.summary || "支持爽点切片秒开与跨端云存档。";
    metaGrid.replaceChildren();
    for (const [k, v] of [
      ["版本", item.label || "v1"],
      ["画幅", item.orientation === "portrait" ? "竖屏 9:16" : "横屏 16:9"],
      ["首跳预热", formatBytes(clip.preloadBytes)],
      ["整包体量", formatBytes(item.totalBytes || 0)],
    ]) {
      const cell = node("div", "", "gf-meta-cell");
      cell.append(node("span", k, "muted"), node("strong", v));
      metaGrid.append(cell);
    }
    saveHint.textContent = connected()
      ? "云存档已就绪：游戏内保存将永久同步至当前账号。"
      : "访客试玩模式：当前页内存暂存进度，登录后跨五端永久云同步。";
    void socialCard.syncPublication(item.publicationId);

    if (!playing) {
      if (video.getAttribute?.("src") !== clip.clipUrl) video.setAttribute("src", clip.clipUrl);
      video.play?.().catch(() => {});
      prewarm.schedule(item, clip, items[gameIndex + 1] || null);
    }
  }

  function launchGame(mode) {
    const item = currentItem();
    const clip = currentClip();
    if (!item || !clip) return;
    prewarm.stop();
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
    destroyActiveGame();
    void stepGame(1);
  });
  capFullBtn.addEventListener("click", () => launchGame("full"));
  playSliceBtn.addEventListener("click", () => launchGame("slice"));
  playFullBtn.addEventListener("click", () => launchGame("full"));
  function stepClip(delta) {
    const item = currentItem();
    if (playing || !item) return;
    const target = clipIndex + delta;
    if (target >= 0 && target < getClipDeck(item).length) {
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
    if (target >= items.length && nextAfter && !socialFilter) {
      if (appending) return;
      const current = pageController;
      appending = true;
      try {
        await fetchPublicPage(nextAfter, true);
        if (current !== pageController || target !== gameIndex + delta || playing) return;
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

  async function fetchPublicPage(after = "", append = false, reload = false) {
    const params = new URLSearchParams({ limit: "10" });
    if (orientationFilter) params.set("orientation", orientationFilter);
    if (searchQuery) params.set("q", searchQuery);
    if (after) params.set("after", after);
    const { signal } = pageController;
    const page = await api(`/v1/games/feed?${params}`, { publicRead: true, reload, signal });
    if (signal.aborted) return;
    const valid = (page.items || []).filter(
      (entry) => Array.isArray(entry?.climaxSlices) && entry.climaxSlices.length > 0,
    );
    items = append ? [...items, ...valid] : valid;
    nextAfter = page.nextAfter || null;
    if (!append) {
      gameIndex = 0;
      clipIndex = items[0]?.overviewClip ? 1 : 0;
    }
    paintCurrentCard();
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
        const shared = await api(`/v1/games/feed/${encodeURIComponent(share.publication)}`, {
          publicRead: true,
          reload,
          signal,
        });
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
      if (socialFilter) {
        const list = await api(`/v1/me/game-social?kind=${encodeURIComponent(socialFilter)}`, {
          signal,
        });
        if (signal.aborted) return;
        const fullItems = await Promise.all(
          (list.items || []).map((entry) =>
            api(`/v1/games/feed/${entry.publicationId}`, { publicRead: true, signal }),
          ),
        );
        if (signal.aborted) return;
        items = fullItems;
        nextAfter = null;
        gameIndex = 0;
        clipIndex = items[0]?.overviewClip ? 1 : 0;
        paintCurrentCard();
        setStatus(`已加载 ${items.length} 款个人互动游戏。`);
        return;
      }
      await fetchPublicPage("", false, reload);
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
    resetIdentity() {
      bridge.clearSaves();
      socialCard.invalidate();
      paintCurrentCard();
    },
  };
}

async function initAuthAndBoot() {
  const feed = bootFeed();
  await bindFeedAuthHeader({
    el,
    setStatus,
    onLogout: () => feed.resetIdentity(),
  });
  await feed.loadFeed();
}

void initAuthAndBoot();
