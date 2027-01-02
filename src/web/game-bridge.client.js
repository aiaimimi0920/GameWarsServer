import { api, connected, identityGeneration } from "./api.client.js";

export const GAMEWARS_BRIDGE_PROTOCOL = "gamewars-bridge-v1";

export function node(tag, text = "", className = "") {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}

export function labeledControl(id, labelText, control) {
  const label = node("label", labelText);
  label.setAttribute("for", id);
  control.id = id;
  label.append(control);
  return label;
}

export function inputControl(attrs = {}) {
  const input = document.createElement("input");
  for (const [k, v] of Object.entries(attrs)) {
    if (v === true) input.setAttribute(k, "");
    else if (v !== false && v !== undefined) input.setAttribute(k, String(v));
  }
  return input;
}

export function selectControl(options) {
  const sel = document.createElement("select");
  for (const [value, text] of options) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = text;
    sel.append(opt);
  }
  return sel;
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function createClipDeckCache() {
  const cache = new WeakMap();
  return (item) => {
    let deckList = cache.get(item);
    if (!deckList) {
      deckList = buildClipDeck(item);
      cache.set(item, deckList);
    }
    return deckList;
  };
}

export function createFeedRailView() {
  const rail = node("aside", "", "gf-rail");
  const railTop = node("div");
  const railTitle = Object.assign(node("h2", ""), { id: "store-game-title" });
  const railSummary = node("p", "", "muted");
  const metaGrid = node("div", "", "gf-meta-grid");
  const metaValues = [];
  for (const label of ["版本", "画幅", "首跳预热", "整包体量"]) {
    const cell = node("div", "", "gf-meta-cell");
    const value = node("strong", "");
    cell.append(node("span", label, "muted"), value);
    metaGrid.append(cell);
    metaValues.push(value);
  }
  const saveHint = Object.assign(node("p", "", "muted"), { id: "store-game-save-status" });
  let renderedItem = null;
  let renderedPreload = -1;
  let renderedConnected = null;

  function syncSaveHint() {
    const isConnected = connected();
    if (renderedConnected === isConnected) return;
    renderedConnected = isConnected;
    saveHint.textContent = isConnected
      ? "云存档已就绪：游戏内保存将永久同步至当前账号。"
      : "访客试玩模式：当前页内存暂存进度，登录后跨五端永久云同步。";
  }

  return {
    rail,
    railTop,
    saveHint,
    mount(socialElement, navElement) {
      railTop.append(
        node("p", "当前游戏档案", "kicker"),
        railTitle,
        railSummary,
        metaGrid,
        saveHint,
        socialElement,
      );
      rail.append(railTop, navElement);
    },
    paint(item, clip) {
      if (renderedItem !== item) {
        renderedItem = item;
        renderedPreload = clip.preloadBytes;
        railTitle.textContent = item.title;
        railSummary.textContent = item.summary || "支持爽点切片秒开与跨端云存档。";
        metaValues[0].textContent = item.label || "v1";
        metaValues[1].textContent = item.orientation === "portrait" ? "竖屏 9:16" : "横屏 16:9";
        metaValues[2].textContent = formatBytes(clip.preloadBytes);
        metaValues[3].textContent = formatBytes(item.totalBytes || 0);
      } else if (renderedPreload !== clip.preloadBytes) {
        renderedPreload = clip.preloadBytes;
        metaValues[2].textContent = formatBytes(clip.preloadBytes);
      }
      syncSaveHint();
    },
    syncSaveHint,
    reset(clearAuth = false) {
      renderedItem = null;
      renderedPreload = -1;
      if (clearAuth) renderedConnected = null;
    },
  };
}

export function buildClipDeck(item) {
  const clips = [];
  if (item.overviewClip) {
    const primary =
      item.climaxSlices.find((s) => s.id === item.defaultSliceId) || item.climaxSlices[0] || {};
    clips.push({
      kind: "overview",
      sliceId: primary.id || "",
      title: item.overviewClip.title,
      clipUrl: item.overviewClip.clipUrl,
      durationMs: item.overviewClip.durationMs,
      loadoutTags: primary.loadoutTags || [],
      preloadBytes: primary.preloadBytes || 0,
      presetPath: primary.presetPath || "",
      presetUrl: primary.presetUrl || "",
      preloadFiles: primary.preloadFiles || [],
    });
  }
  for (const [idx, slice] of item.climaxSlices.entries()) {
    clips.push({
      kind: "slice",
      ordinal: idx + 1,
      sliceId: slice.id,
      title: slice.title,
      clipUrl: slice.clipUrl,
      durationMs: slice.durationMs,
      loadoutTags: slice.loadoutTags || [],
      preloadBytes: slice.preloadBytes || 0,
      presetPath: slice.presetPath,
      presetUrl: slice.presetUrl,
      preloadFiles: slice.preloadFiles || [],
    });
  }
  return clips;
}

function makeSessionId() {
  if (typeof crypto?.randomUUID === "function") return `web-${crypto.randomUUID()}`;
  const raw = new Uint8Array(16);
  crypto.getRandomValues(raw);
  return `web-${[...raw].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * 统一管理不透明源 `<iframe sandbox="allow-scripts">` 沙箱与宿主之间的 `gamewars-bridge-v1`
 * MessageChannel 专属端口握手、sessionId 绑定、生命周期同步及云存档（读/写/列表/删除）中继。
 */
export function attachGameWarsHostBridge({ getSession, onReady, onSaveSynced }) {
  const saveRevisions = new Map();
  const guestSaves = new Map();
  let boundIframe = null;
  let boundSessionId = "";
  let boundPort = null;
  let boundBootstrapped = false;
  let pendingLaunch = null;

  function cancelLaunch() {
    pendingLaunch?.controller.abort();
    pendingLaunch = null;
  }

  // 仅在点击后启动；私有结果不可跨 iframe、作品、权限或登录代际复用。
  function prepareLaunch(active = getSession()) {
    if (!active?.iframe) return null;
    const { iframe, gameId, allowCloudSave } = active;
    const url = active.mode === "slice" ? active.presetUrl : null;
    const identity = identityGeneration();
    if (
      pendingLaunch?.iframe === iframe &&
      pendingLaunch.url === url &&
      pendingLaunch.gameId === gameId &&
      pendingLaunch.identity === identity &&
      pendingLaunch.allowCloudSave === allowCloudSave
    )
      return pendingLaunch;
    cancelLaunch();
    const controller = new AbortController();
    const { signal } = controller;
    const preset = url
      ? fetch(url, { credentials: "omit", signal })
          .then((res) => (res.ok ? res.json() : null))
          .catch(() => null)
      : null;
    const save =
      allowCloudSave && gameId && connected()
        ? api(`/v1/me/games/${gameId}/saves/progress`, { signal }).catch(() => null)
        : null;
    pendingLaunch = { iframe, url, identity, gameId, allowCloudSave, controller, preset, save };
    return pendingLaunch;
  }

  function closeBoundPort() {
    if (boundPort) {
      try {
        boundPort.onmessage = null;
        boundPort.close?.();
      } catch {}
      boundPort = null;
    }
  }

  function ensureBoundIframe(active) {
    if (!active?.iframe) return "";
    if (boundIframe !== active.iframe) {
      closeBoundPort();
      boundIframe = active.iframe;
      boundSessionId = active.sessionId || makeSessionId();
      boundBootstrapped = false;
    }
    return boundSessionId;
  }

  function sendToGame(active, sessionId, payload) {
    const envelope = { protocol: GAMEWARS_BRIDGE_PROTOCOL, sessionId, ...payload };
    if (boundPort && boundIframe === active.iframe) {
      boundPort.postMessage(envelope);
    } else {
      active.iframe.contentWindow?.postMessage(envelope, "*");
    }
  }

  async function dispatchBridgeMessage(active, sessionId, data) {
    if (!data || typeof data !== "object" || data.protocol !== GAMEWARS_BRIDGE_PROTOCOL) return;
    const { gameId, mode, sliceId, title, loadoutTags, presetPath, allowCloudSave } = active;
    const reply = (payload) => sendToGame(active, sessionId, payload);

    if (data.type === "gamewars:sdk-hello") {
      const launch = prepareLaunch(active);
      const [preset, saved] = await Promise.all([launch.preset, launch.save]);
      if (
        pendingLaunch !== launch ||
        getSession()?.iframe !== active.iframe ||
        boundSessionId !== sessionId
      )
        return;
      pendingLaunch = null;
      const key = `${gameId}:progress`;
      const resolved =
        launch.identity === identityGeneration() &&
        saved?.slot === "progress" &&
        Number.isSafeInteger(saved.revision) &&
        saved.revision >= 0 &&
        (saved.revision === 0 ? saved.data === null : Object.hasOwn(saved, "data"));
      if (resolved) saveRevisions.set(key, saved.revision);
      else saveRevisions.delete(key);
      const initialSave = resolved
        ? saved.data
        : allowCloudSave && gameId && !connected()
          ? (guestSaves.get(key)?.data ?? null)
          : null;
      reply({
        type: "gamewars:init",
        context: {
          sessionId,
          mode,
          sliceId: mode === "full" ? "" : sliceId,
          sliceTitle: title,
          loadoutTags: mode === "full" ? [] : loadoutTags,
          presetPath,
          preset,
          initialSave,
          initialSaveSlot: resolved ? "progress" : null,
        },
      });
      reply({ type: "gamewars:lifecycle", state: document.hidden ? "pause" : "resume" });
      return;
    }

    if (!boundBootstrapped || typeof data.sessionId !== "string" || data.sessionId !== sessionId) {
      return;
    }

    if (data.type === "gamewars:ready") {
      onReady?.(active);
      return;
    }

    if (data.type === "gamewars:save" && data.reqId) {
      const slot = String(data.slot || "progress").slice(0, 64);
      const mapKey = `${gameId}:${slot}`;
      try {
        if (allowCloudSave && gameId && connected()) {
          const reqId = data.reqId;
          const path = `/v1/me/games/${gameId}/saves/${encodeURIComponent(slot)}`;
          const identity = identityGeneration();
          let expectedRevision = saveRevisions.get(mapKey);
          if (expectedRevision === undefined) {
            const cur = await api(`${path}?view=revision`);
            if (identity !== identityGeneration() || sessionId !== boundSessionId) return;
            if (cur.slot !== slot || !Number.isSafeInteger(cur.revision) || cur.revision < 0)
              throw new Error("INVALID_SAVE_REVISION");
            expectedRevision = cur.revision;
            saveRevisions.set(mapKey, expectedRevision);
          }
          const saved = await api(path, {
            method: "PUT",
            body: { expectedRevision, clientPlatform: "web", data: data.data },
          });
          if (identity !== identityGeneration()) return;
          saveRevisions.set(mapKey, saved.revision);
          onSaveSynced?.(slot, saved.revision);
          reply({ type: "gamewars:save:ack", reqId, ok: true, slot, revision: saved.revision });
        } else {
          const cur = guestSaves.get(mapKey) || { revision: 0 };
          const next = { revision: cur.revision + 1, data: data.data, updatedAt: Date.now() };
          guestSaves.set(mapKey, next);
          reply({
            type: "gamewars:save:ack",
            reqId: data.reqId,
            ok: true,
            slot,
            revision: next.revision,
          });
        }
      } catch (err) {
        if (err.status === 409) saveRevisions.delete(mapKey);
        reply({ type: "gamewars:save:ack", reqId: data.reqId, ok: false, error: err.message });
      }
      return;
    }

    if (data.type === "gamewars:load" && data.reqId) {
      const slot = String(data.slot || "progress").slice(0, 64);
      const mapKey = `${gameId}:${slot}`;
      try {
        if (allowCloudSave && gameId && connected()) {
          const loaded = await api(`/v1/me/games/${gameId}/saves/${encodeURIComponent(slot)}`);
          saveRevisions.set(mapKey, loaded.revision || 0);
          reply({
            type: "gamewars:load:ack",
            reqId: data.reqId,
            ok: true,
            slot,
            revision: loaded.revision || 0,
            data: loaded.data,
          });
        } else {
          const entry = guestSaves.get(mapKey);
          reply({
            type: "gamewars:load:ack",
            reqId: data.reqId,
            ok: true,
            slot,
            revision: entry?.revision || 0,
            data: entry?.data ?? null,
          });
        }
      } catch (err) {
        reply({ type: "gamewars:load:ack", reqId: data.reqId, ok: false, error: err.message });
      }
      return;
    }

    if (data.type === "gamewars:delete-save" && data.reqId) {
      const slot = String(data.slot || "progress").slice(0, 64);
      const mapKey = `${gameId}:${slot}`;
      try {
        let deleted = false;
        if (allowCloudSave && gameId && connected()) {
          const res = await api(`/v1/me/games/${gameId}/saves/${encodeURIComponent(slot)}`, {
            method: "DELETE",
          });
          deleted = !!res.deleted;
          saveRevisions.set(mapKey, 0);
        } else {
          deleted = guestSaves.delete(mapKey);
        }
        reply({ type: "gamewars:delete-save:ack", reqId: data.reqId, ok: true, slot, deleted });
      } catch (err) {
        reply({
          type: "gamewars:delete-save:ack",
          reqId: data.reqId,
          ok: false,
          error: err.message,
        });
      }
      return;
    }

    if (data.type === "gamewars:list-saves" && data.reqId) {
      try {
        let items = [];
        if (allowCloudSave && gameId && connected()) {
          const res = await api(`/v1/me/games/${gameId}/saves`);
          items = res.items || [];
        } else {
          const prefix = `${gameId}:`;
          for (const [k, v] of guestSaves.entries()) {
            if (k.startsWith(prefix)) {
              items.push({
                slot: k.slice(prefix.length),
                revision: v.revision,
                updatedAt: v.updatedAt || 0,
              });
            }
          }
        }
        reply({ type: "gamewars:list-saves:ack", reqId: data.reqId, ok: true, items });
      } catch (err) {
        reply({
          type: "gamewars:list-saves:ack",
          reqId: data.reqId,
          ok: false,
          error: err.message,
        });
      }
    }
  }

  window.addEventListener?.("message", async (event) => {
    const active = getSession();
    if (!active?.iframe || event.source !== active.iframe.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.protocol !== GAMEWARS_BRIDGE_PROTOCOL) return;
    const sessionId = ensureBoundIframe(active);
    if (data.type === "gamewars:sdk-hello") {
      if (boundBootstrapped) return;
      boundBootstrapped = true;
      const incomingPort = event.ports?.[0];
      if (incomingPort) {
        closeBoundPort();
        boundPort = incomingPort;
        boundPort.onmessage = (portEvt) => {
          if (
            portEvt.data?.type === "gamewars:sdk-hello" ||
            portEvt.data?.sessionId !== boundSessionId
          )
            return;
          const cur = getSession();
          if (!cur || cur.iframe !== boundIframe) return;
          void dispatchBridgeMessage(cur, boundSessionId, portEvt.data);
        };
        boundPort.start?.();
      }
      await dispatchBridgeMessage(active, sessionId, data);
      return;
    }
    if (boundPort) return;
    await dispatchBridgeMessage(active, sessionId, data);
  });

  document.addEventListener?.("visibilitychange", () => {
    const active = getSession();
    if (!active?.iframe || active.iframe !== boundIframe || !boundSessionId || !boundBootstrapped) {
      return;
    }
    sendToGame(active, boundSessionId, {
      type: "gamewars:lifecycle",
      state: document.hidden ? "pause" : "resume",
    });
  });

  return {
    prepareLaunch,
    resetSession() {
      cancelLaunch();
      closeBoundPort();
      boundIframe = null;
      boundSessionId = "";
      boundBootstrapped = false;
    },
    clearSaves() {
      cancelLaunch();
      saveRevisions.clear();
      guestSaves.clear();
    },
  };
}
