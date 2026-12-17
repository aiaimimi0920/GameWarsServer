import { api, connected } from "./api.client.js";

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

export function buildClipDeck(item) {
  const clips = [];
  if (item.overviewClip) {
    const primary = item.climaxSlices[0] || {};
    clips.push({
      kind: "overview",
      sliceId: item.defaultSliceId || primary.id || "",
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

/**
 * 统一管理不透明源 `<iframe sandbox="allow-scripts">` 沙箱与宿主之间的 `gamewars-bridge-v1` 握手及云存档中继。
 */
export function attachGameWarsHostBridge({ getSession, onReady, onSaveSynced }) {
  const saveRevisions = new Map();
  const guestSaves = new Map();

  window.addEventListener?.("message", async (event) => {
    const active = getSession();
    if (!active?.iframe || event.source !== active.iframe.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.protocol !== GAMEWARS_BRIDGE_PROTOCOL) return;

    const {
      iframe,
      gameId,
      mode,
      sliceId,
      title,
      loadoutTags,
      presetPath,
      presetUrl,
      allowCloudSave,
    } = active;
    const reply = (payload) =>
      iframe.contentWindow?.postMessage({ protocol: GAMEWARS_BRIDGE_PROTOCOL, ...payload }, "*");

    if (data.type === "gamewars:sdk-hello") {
      let preset = null;
      if (mode === "slice" && presetUrl) {
        try {
          const res = await fetch(presetUrl, { credentials: "omit" });
          if (res.ok) preset = await res.json();
        } catch {
          preset = null;
        }
      }
      let initialSave = null;
      if (allowCloudSave && gameId) {
        if (connected()) {
          try {
            const saved = await api(`/v1/me/games/${gameId}/saves/progress`);
            saveRevisions.set(`${gameId}:progress`, saved.revision || 0);
            initialSave = saved.data;
          } catch {
            initialSave = null;
          }
        } else {
          initialSave = guestSaves.get(`${gameId}:progress`)?.data ?? null;
        }
      }
      reply({
        type: "gamewars:init",
        context: {
          mode,
          sliceId: mode === "full" ? "" : sliceId,
          sliceTitle: title,
          loadoutTags: mode === "full" ? [] : loadoutTags,
          presetPath,
          preset,
          initialSave,
        },
      });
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
          if (!saveRevisions.has(mapKey)) {
            const cur = await api(`/v1/me/games/${gameId}/saves/${encodeURIComponent(slot)}`);
            saveRevisions.set(mapKey, cur.revision || 0);
          }
          const expectedRevision = saveRevisions.get(mapKey) || 0;
          const saved = await api(`/v1/me/games/${gameId}/saves/${encodeURIComponent(slot)}`, {
            method: "PUT",
            body: { expectedRevision, clientPlatform: "web", data: data.data },
          });
          saveRevisions.set(mapKey, saved.revision);
          onSaveSynced?.(slot, saved.revision);
          reply({
            type: "gamewars:save:ack",
            reqId: data.reqId,
            ok: true,
            revision: saved.revision,
          });
        } else {
          const cur = guestSaves.get(mapKey) || { revision: 0 };
          const next = { revision: cur.revision + 1, data: data.data };
          guestSaves.set(mapKey, next);
          reply({
            type: "gamewars:save:ack",
            reqId: data.reqId,
            ok: true,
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
    }
  });

  return {
    clearSaves() {
      saveRevisions.clear();
      guestSaves.clear();
    },
  };
}
