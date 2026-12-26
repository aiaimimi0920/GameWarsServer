import {
  api,
  connected,
  logoutSession,
  operationKey,
  readSession,
  setCredential,
  setSession,
  withResponse,
} from "./api.client.js";
import {
  formatBytes,
  inputControl,
  labeledControl,
  node,
  selectControl,
  sha256Hex,
} from "./game-bridge.client.js";
import { createReviewerPanel } from "./workspace-review.client.js";

const el = (id) => document.getElementById(id);

function setBanner(message, tone = "info") {
  const b = el("ws-banner");
  if (!b) return;
  b.textContent = message;
  b.dataset.tone = tone;
}

function normalizeRelativePath(file) {
  const raw = (file.webkitRelativePath || file.name || "").replaceAll("\\", "/");
  const parts = raw.split("/").filter(Boolean);
  return parts.length > 1 ? parts.slice(1).join("/") : parts[0] || "";
}

function initCreatorProfileSection(onAuthChanged) {
  const stage = el("creator-profile-stage");
  if (!stage) return { sync: async () => {} };

  const head = node("div", "", "wb-stage-header");
  const titleWrap = node("div", "", "wb-stack");
  titleWrap.append(
    node("p", "创作者公开档案", "kicker"),
    node("h3", "设置你在 GameWars 游戏流展示的创作者昵称与简介"),
  );
  head.append(titleWrap, node("span", "公开作者 ID 与账号主体隔离", "muted"));

  const form = node("form", "", "wb-field-grid");
  const nameInput = inputControl({
    maxlength: 48,
    required: true,
    placeholder: "例如：星刃工作室",
  });
  const bioInput = inputControl({ maxlength: 200, placeholder: "一句话介绍你的代表玩法风格" });
  const saveBtn = Object.assign(node("button", "保存公开创作者资料", "primary"), {
    type: "submit",
  });
  const tokenInput = inputControl({ placeholder: "可选：本地 trial 模式粘贴 Bearer 令牌" });
  const applyTokenBtn = Object.assign(node("button", "应用测试令牌"), { type: "button" });
  const tokenBar = node("div", "", "toolbar");
  tokenBar.append(tokenInput, applyTokenBtn);

  form.append(
    labeledControl("creator-name", "公开创作者昵称（1–48 字）", nameInput),
    labeledControl("creator-bio", "创作者简介（最多 200 字）", bioInput),
    saveBtn,
  );
  stage.append(head, form, tokenBar);

  applyTokenBtn.addEventListener("click", () => {
    const raw = tokenInput.value.trim();
    if (!raw) return;
    setCredential(raw);
    const pill = el("ws-session");
    if (pill) pill.textContent = "已加载 Bearer 令牌";
    setBanner("已切换至 Bearer 令牌身份。", "success");
    void sync();
    void onAuthChanged();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!connected()) {
      setBanner("请先登录 NAccount 或应用测试令牌。", "error");
      return;
    }
    try {
      const res = await api("/v1/me/game-creator", {
        method: "PUT",
        body: { displayName: nameInput.value.trim(), bio: bioInput.value.trim() },
      });
      setBanner(`创作者档案已更新：${res.creator.displayName}（ID: ${res.creator.id}）`, "success");
    } catch (err) {
      setBanner(`更新创作者档案失败：${err.message}`, "error");
    }
  });

  async function sync() {
    if (!connected()) return;
    try {
      const res = await api("/v1/me/game-creator");
      if (res.creator) {
        nameInput.value = res.creator.displayName || "";
        bioInput.value = res.creator.bio || "";
      }
    } catch {}
  }

  return { sync };
}

function initGameWorkbench() {
  const stage = el("game-stage");
  if (!stage) return { refreshAll: async () => {} };

  let myGames = [];
  let selectedGame = null;

  const header = node("div", "", "wb-stage-header");
  const headText = node("div");
  headText.append(
    node("p", "GameWars 分片游戏引擎与审核台", "kicker"),
    Object.assign(node("h2", "1 GiB 分片去重上传、爽点实机并排审核与上架"), { id: "game-heading" }),
  );
  const refreshAllBtn = Object.assign(node("button", "刷新我的游戏与待审队列", "primary"), {
    type: "button",
    id: "refresh-games-workbench",
  });
  header.append(headText, refreshAllBtn);

  const grid = node("div", "", "wb-grid-2");
  const creatorPanel = node("article", "", "wb-panel");
  const creatorHead = node("div", "", "wb-panel-head");
  creatorHead.append(node("h3", "创作者：登记游戏与上传 gamewars.game.json 分片目录"));

  const createGameForm = Object.assign(node("form", "", "wb-stack wb-divider-block"), {
    id: "game-create-form",
  });
  const slugInput = inputControl({
    maxlength: 64,
    required: true,
    placeholder: "sky-blade-bastion",
  });
  const orientSelect = selectControl([
    ["landscape", "横屏 16:9（Landscape）"],
    ["portrait", "竖屏 9:16（Portrait）"],
    ["adaptive", "自适应（Adaptive）"],
  ]);
  const createGrid = node("div", "", "wb-field-grid");
  createGrid.append(
    labeledControl("game-slug", "唯一标识 Slug", slugInput),
    labeledControl("game-orient", "标准画幅", orientSelect),
  );
  const titleInput = inputControl({
    maxlength: 120,
    required: true,
    placeholder: "例如：浮空刃城",
  });
  const summaryInput = inputControl({
    maxlength: 240,
    placeholder: "一句话说明核心玩法与爽点开局",
  });
  const createSubmit = Object.assign(node("button", "登记新游戏", "primary"), { type: "submit" });
  createGameForm.append(
    createGrid,
    labeledControl("game-title", "游戏名称（最多 120 字）", titleInput),
    labeledControl("game-summary", "一句话卖点（最多 240 字）", summaryInput),
    createSubmit,
  );

  const gamesList = Object.assign(node("div", "", "rows"), { id: "my-games-list" });
  const bundleForm = Object.assign(node("form", "", "wb-stack wb-divider-block"), {
    id: "game-bundle-form",
  });
  const verLabelInput = inputControl({ maxlength: 64, required: true, value: "v1.0.0" });
  const dirInput = inputControl({
    type: "file",
    webkitdirectory: true,
    multiple: true,
    required: true,
  });
  const bundleGrid = node("div", "", "wb-field-grid");
  bundleGrid.append(
    labeledControl("game-ver-label", "版本标签", verLabelInput),
    labeledControl("game-dir-files", "选择含 gamewars.game.json 的游戏目录", dirInput),
  );
  const uploadSubmit = Object.assign(node("button", "校验清单、差量去重上传并提审", "primary"), {
    type: "submit",
  });
  bundleForm.append(bundleGrid, uploadSubmit);
  const ownerVersionsBox = Object.assign(node("div", "", "rows"), { id: "game-owner-versions" });
  creatorPanel.append(creatorHead, createGameForm, gamesList, bundleForm, ownerVersionsBox);

  const reviewer = createReviewerPanel({ setBanner, onReviewed: () => refreshAll() });
  grid.append(creatorPanel, reviewer.element);
  stage.append(header, grid);

  function renderMyGames() {
    gamesList.replaceChildren();
    if (!myGames.length) {
      gamesList.append(node("p", "暂无已登记游戏，请先在上方创建。", "muted"));
      return;
    }
    for (const g of myGames) {
      const card = node("div", "", "row-card");
      const pubText = g.publication ? ` · 发布状态：${g.publication.state}` : " · 未上架";
      card.append(
        node("strong", `${g.title} (${g.slug})`),
        node("span", `画幅：${g.orientation} · rev ${g.revision}${pubText}`, "muted"),
      );
      const bar = node("div", "", "toolbar");
      const selectBtn = Object.assign(
        node("button", selectedGame?.id === g.id ? "✓ 当前选中" : "管理版本"),
        { type: "button" },
      );
      selectBtn.addEventListener("click", () => {
        selectedGame = g;
        renderMyGames();
        void loadOwnerVersions(g.id);
      });
      bar.append(selectBtn);
      if (g.publication?.state === "published") {
        const playLink = Object.assign(node("a", "打开秒玩页 ↗", "gw-nav-link"), {
          href: `/?publication=${encodeURIComponent(g.publication.id)}`,
        });
        const unlistBtn = Object.assign(node("button", "即时下架", "danger"), { type: "button" });
        unlistBtn.addEventListener("click", async () => {
          try {
            const op = operationKey("game:unlist", {
              id: g.publication.id,
              rev: g.publication.revision,
            });
            await api(`/v1/game-publications/${g.publication.id}/unlist`, {
              method: "POST",
              key: op.key,
              body: { revision: g.publication.revision },
            });
            setBanner(`《${g.title}》已下架并清理边缘缓存。`, "success");
            await refreshAll();
          } catch (err) {
            setBanner(`下架失败：${err.message}`, "error");
          }
        });
        bar.append(playLink, unlistBtn);
      }
      card.append(bar);
      gamesList.append(card);
    }
  }

  async function loadOwnerVersions(gameId) {
    try {
      const res = await api(`/v1/games/${gameId}/versions`);
      if (selectedGame?.id !== gameId) return;
      ownerVersionsBox.replaceChildren();
      for (const v of res.items || []) {
        const card = node("div", "", "row-card");
        card.append(
          node("strong", `版本 ${v.label} · 状态：${v.state}`),
          node("span", `文件数：${v.fileCount} · 缺失分块：${v.missingBlobCount}`, "muted"),
        );
        if (v.state === "approved" && v.publication?.state !== "published") {
          const pubBtn = Object.assign(node("button", "发布至 GameWars 首页流", "primary"), {
            type: "button",
          });
          pubBtn.addEventListener("click", async () => {
            try {
              const op = operationKey("game:publish", { id: v.id, rev: v.revision });
              await api(`/v1/game-versions/${v.id}/publish`, {
                method: "POST",
                key: op.key,
                body: { revision: v.revision },
              });
              setBanner(`版本 ${v.label} 已正式上架 GameWars！`, "success");
              await refreshAll();
            } catch (err) {
              setBanner(`发布失败：${err.message}`, "error");
            }
          });
          card.append(pubBtn);
        }
        ownerVersionsBox.append(card);
      }
    } catch (err) {
      setBanner(`读取版本列表失败：${err.message}`, "error");
    }
  }

  createGameForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const payload = {
        slug: slugInput.value.trim(),
        title: titleInput.value.trim(),
        summary: summaryInput.value.trim(),
        orientation: orientSelect.value,
        controls: ["touch", "keyboard", "mouse", "gamepad"],
      };
      const op = operationKey("game:create", payload);
      const created = await api("/v1/games", { method: "POST", key: op.key, body: payload });
      selectedGame = created;
      setBanner(`游戏《${created.title}》登记成功！`, "success");
      await refreshAll();
    } catch (err) {
      setBanner(`登记游戏失败：${err.message}`, "error");
    }
  });

  dirInput.addEventListener("change", async () => {
    const manifestFile = [...(dirInput.files || [])].find(
      (f) => normalizeRelativePath(f) === "gamewars.game.json",
    );
    if (!manifestFile) return;
    if (manifestFile.size > 256 * 1024) {
      setBanner("清单超过 256 KiB。", "error");
      return;
    }
    try {
      const manifest = JSON.parse(await manifestFile.text());
      const matched = manifest.slug ? myGames.find((g) => g.slug === manifest.slug) : null;
      if (matched) {
        selectedGame = matched;
        renderMyGames();
        void loadOwnerVersions(matched.id);
        setBanner(`已识别清单并自动选中游戏《${matched.title}》（${matched.slug}）。`, "success");
      } else {
        if (typeof manifest.slug === "string" && manifest.slug) slugInput.value = manifest.slug;
        if (typeof manifest.title === "string" && manifest.title) titleInput.value = manifest.title;
        if (typeof manifest.summary === "string" && manifest.summary) {
          summaryInput.value = manifest.summary;
        }
        if (["landscape", "portrait", "adaptive"].includes(manifest.orientation)) {
          orientSelect.value = manifest.orientation;
        }
        setBanner(
          `已从 gamewars.game.json 预填新游戏表单（${manifest.slug || "未命名"}），请先点击「登记新游戏」。`,
        );
      }
    } catch {
      setBanner("解析所选目录中的 gamewars.game.json 失败，请检查 JSON 语法。", "error");
    }
  });

  bundleForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (uploadSubmit.disabled) return;
    if (!selectedGame) {
      setBanner("请先在上方列表选中要上传版本的游戏。", "error");
      return;
    }
    const byPath = new Map();
    for (const f of [...(dirInput.files || [])]) {
      const rel = normalizeRelativePath(f);
      if (rel && !rel.startsWith(".")) byPath.set(rel, f);
    }
    const manifestFile = byPath.get("gamewars.game.json");
    if (!manifestFile) {
      setBanner("所选目录根部缺少 gamewars.game.json 清单文件。", "error");
      return;
    }
    const game = selectedGame;
    const label = verLabelInput.value.trim();
    const controller = new AbortController();
    uploadSubmit.disabled = true;
    try {
      byPath.delete("gamewars.game.json");
      const entries = [...byPath.entries()];
      if (manifestFile.size > 256 * 1024 || !entries.length || entries.length > 512) {
        throw new Error("清单不得超过 256 KiB，游戏文件数须为 1–512。");
      }
      let total = 0;
      for (const [path, file] of entries) {
        if (!file.size || file.size > 32 * 1024 * 1024) throw new Error(`分块大小无效：${path}`);
        total += file.size;
      }
      if (total > 1024 ** 3) throw new Error("游戏总大小超过 1 GiB。");
      const manifest = JSON.parse(await manifestFile.text());
      const filesMeta = new Array(entries.length);
      const filesBySha = new Map();
      // 4 路有界并发计算本地分块 SHA-256 并仅保留轻量 File 句柄，兼顾多核吞吐与有界内存占用
      let hashCursor = 0;
      let hashedCount = 0;
      const hashWorkers = Math.min(4, entries.length);
      await Promise.all(
        Array.from({ length: hashWorkers }, async () => {
          while (!controller.signal.aborted && hashCursor < entries.length) {
            const idx = hashCursor;
            hashCursor += 1;
            const [relPath, fileObj] = entries[idx];
            const buf = await fileObj.arrayBuffer();
            const sha = await sha256Hex(buf);
            filesMeta[idx] = { path: relPath, sha256: sha, size: buf.byteLength };
            if (!filesBySha.has(sha)) filesBySha.set(sha, fileObj);
            hashedCount += 1;
            if (hashedCount === 1 || hashedCount % 8 === 0 || hashedCount === entries.length) {
              setBanner(`正在并发计算本地分块 SHA-256 摘要（${hashedCount}/${entries.length}）…`);
            }
          }
        }),
      );
      const opCreate = operationKey("version:create", { g: game.id, l: label });
      const ver = await api(`/v1/games/${game.id}/versions?view=upload`, {
        method: "POST",
        key: opCreate.key,
        body: { label, gameRevision: game.revision, manifest, files: filesMeta },
      });
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ver?.id) ||
        !Number.isSafeInteger(ver.revision) ||
        ver.revision < 1 ||
        ver.label !== label ||
        !Array.isArray(ver.missingBlobs) ||
        ver.missingBlobs.length > filesBySha.size
      )
        throw new Error("上传计划无效");
      // 开启并发前核对整份计划；移走已选中的文件，剩下的就是去重复用量。
      let totalMissingBytes = 0;
      const missingList = ver.missingBlobs.map(({ sha256, size }) => {
        const file = filesBySha.get(sha256);
        if (!file || file.size !== size) throw new Error("上传计划无效");
        filesBySha.delete(sha256);
        totalMissingBytes += size;
        return { sha256, file };
      });
      let completedCount = 0;
      let completedBytes = 0;
      let cursor = 0;
      const workerCount = Math.min(4, missingList.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!controller.signal.aborted && cursor < missingList.length) {
            const idx = cursor;
            cursor += 1;
            const { sha256, file: srcFile } = missingList[idx];
            await withResponse(
              `/v1/games/${game.id}/versions/${ver.id}/blobs/${sha256}?view=ack`,
              { method: "PUT", raw: true, body: srcFile, signal: controller.signal },
              (res) => {
                if (res.status === 204) return;
                if (res.status === 200) return res.json();
                throw new Error(`UNEXPECTED_BLOB_UPLOAD_STATUS: ${res.status}`);
              },
            );
            completedCount += 1;
            completedBytes += srcFile.size;
            setBanner(
              `正在 4 路并发上传缺失分块 ${completedCount}/${missingList.length}（${formatBytes(completedBytes)} / ${formatBytes(totalMissingBytes)}）…`,
            );
          }
        }),
      );
      const opSub = operationKey("version:submit", { v: ver.id, rev: ver.revision });
      const submitted = await api(`/v1/games/${game.id}/versions/${ver.id}/submit?view=upload`, {
        method: "POST",
        key: opSub.key,
        body: { revision: ver.revision },
      });
      if (submitted?.id !== ver.id) throw new Error("提审回执无效");
      setBanner(
        `版本 ${ver.label} 去重上传并提审完成（新传 ${missingList.length} 块，去重复用 ${filesBySha.size} 块）！`,
        "success",
      );
      if (selectedGame?.id === game.id) await loadOwnerVersions(game.id);
    } catch (err) {
      controller.abort();
      setBanner(`上传或提审失败：${err.message}`, "error");
    } finally {
      uploadSubmit.disabled = false;
    }
  });

  async function refreshAll() {
    if (!connected()) return;
    const queueJob = reviewer.refreshQueue();
    try {
      const mine = await api("/v1/me/games");
      myGames = mine.items || [];
      if (!selectedGame && myGames[0]) selectedGame = myGames[0];
      else if (selectedGame)
        selectedGame = myGames.find((g) => g.id === selectedGame.id) || myGames[0] || null;
      renderMyGames();
      if (selectedGame) await loadOwnerVersions(selectedGame.id);
    } catch (err) {
      setBanner(`读取我的游戏失败：${err.message}`, "error");
    }
    await queueJob;
  }

  refreshAllBtn.addEventListener("click", () => void refreshAll());
  return { refreshAll };
}

async function bootWorkspace() {
  const workbench = initGameWorkbench();
  const profile = initCreatorProfileSection(() => workbench.refreshAll());
  const pill = el("ws-session");
  const loginForm = el("ws-login");
  const logoutBtn = el("ws-logout");

  try {
    const sess = await readSession();
    if (sess.enabled && sess.principal && sess.csrf) {
      setSession(sess.csrf);
      if (pill) pill.textContent = `已登录：${sess.principal.slice(0, 18)}`;
      if (logoutBtn) logoutBtn.hidden = false;
      setBanner("已连接 GameWars 工作台。", "success");
      await Promise.all([profile.sync(), workbench.refreshAll()]);
    } else if (sess.enabled) {
      if (pill) pill.textContent = "未登录";
      if (loginForm) loginForm.hidden = false;
      setBanner("请点击右上角登录 NAccount 后管理作品与审核队列。");
    } else if (pill) {
      pill.textContent = "本地回环模式";
    }
  } catch {
    if (pill) pill.textContent = "未登录";
  }

  logoutBtn?.addEventListener("click", async () => {
    const target = await logoutSession();
    window.location.assign(target);
  });
}

void bootWorkspace();
