import { api, operationKey } from "./api.client.js";
import {
  attachGameWarsHostBridge,
  inputControl,
  labeledControl,
  node,
} from "./game-bridge.client.js";

export function createReviewerPanel({ setBanner, onReviewed }) {
  let pendingReviews = [];
  let auditVersion = null;
  let auditTicket = null;
  let activeAuditSlice = null;
  let auditIframe = null;
  const verifiedSlices = new Set();

  const auditPanel = node("article", "", "wb-panel");
  const auditHead = node("div", "", "wb-panel-head");
  auditHead.append(node("h3", "独立审核：爽点短片 vs 第 1 秒实机并排核验台"));
  const queueBox = Object.assign(node("div", "", "rows"), { id: "game-review-queue" });
  const verifierBox = Object.assign(node("div", "", "wb-stack"), { hidden: true });
  const sliceTabBar = node("div", "", "toolbar");
  const sbsGrid = node("div", "", "wb-sbs-grid");

  const videoPane = node("div", "", "wb-sbs-pane");
  videoPane.append(node("header", "左：创作者承诺的爽点实机短片（10–15s）"));
  const auditVideo = Object.assign(document.createElement("video"), {
    controls: true,
    loop: true,
    muted: true,
    playsInline: true,
  });
  videoPane.append(auditVideo);

  const livePane = node("div", "", "wb-sbs-pane");
  livePane.append(node("header", "右：不透明源沙箱第 1 秒实机首帧"));
  const liveHost = node("div", "");
  livePane.append(liveHost);
  sbsGrid.append(videoPane, livePane);

  const verifySliceBtn = Object.assign(node("button", "✓ 核验通过当前爽点"), { type: "button" });
  const reasonInput = inputControl({
    maxlength: 500,
    placeholder: "填写审核意见（批准或驳回理由）",
  });
  const decisionBar = node("div", "", "toolbar");
  const approveBtn = Object.assign(node("button", "全部爽点一致 · 批准版本", "primary"), {
    type: "button",
  });
  const rejectBtn = Object.assign(node("button", "货不对板 · 驳回版本", "danger"), {
    type: "button",
  });
  decisionBar.append(verifySliceBtn, approveBtn, rejectBtn);
  verifierBox.append(
    sliceTabBar,
    sbsGrid,
    labeledControl("review-reason", "审核结论说明", reasonInput),
    decisionBar,
  );
  auditPanel.append(auditHead, queueBox, verifierBox);

  const reviewBridge = attachGameWarsHostBridge({
    getSession() {
      if (!auditIframe || !auditVersion || !activeAuditSlice || !auditTicket) return null;
      return {
        iframe: auditIframe,
        gameId: auditVersion.gameId,
        mode: "slice",
        sliceId: activeAuditSlice.id,
        title: activeAuditSlice.title,
        loadoutTags: activeAuditSlice.loadoutTags || [],
        presetPath: activeAuditSlice.presetPath,
        presetUrl: `${auditTicket.basePath}/${activeAuditSlice.presetPath}`,
        allowCloudSave: false,
      };
    },
    onReady() {
      setBanner(
        `爽点「${activeAuditSlice?.title || ""}」实机首帧已就绪，请核对装备与场景。`,
        "success",
      );
    },
  });

  function paintSliceTabs() {
    sliceTabBar.replaceChildren();
    if (!auditVersion) return;
    for (const s of auditVersion.climaxSlices || []) {
      const checked = verifiedSlices.has(s.id) ? "✓ " : "";
      const btn = Object.assign(node("button", `${checked}${s.title}`), { type: "button" });
      if (activeAuditSlice?.id === s.id) btn.classList.add("primary");
      btn.addEventListener("click", () => mountAuditSlice(s));
      sliceTabBar.append(btn);
    }
  }

  function mountAuditSlice(slice) {
    if (!auditVersion || !auditTicket) return;
    reviewBridge.resetSession();
    activeAuditSlice = slice;
    auditVideo.src = `${auditTicket.basePath}/${slice.clipPath}`;
    auditVideo.play?.().catch(() => {});
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("title", `${auditVersion.title} 审核沙箱`);
    iframe.src = `${auditTicket.entryUrl}?mode=slice&slice=${encodeURIComponent(slice.id)}`;
    auditIframe = iframe;
    liveHost.replaceChildren(iframe);
    paintSliceTabs();
  }

  function renderReviewQueue() {
    queueBox.replaceChildren();
    if (!pendingReviews.length) {
      queueBox.append(node("p", "当前无待审他人的游戏版本。", "muted"));
      return;
    }
    for (const item of pendingReviews) {
      const card = node("div", "", "row-card");
      card.append(
        node("strong", `${item.title} · ${item.label}`),
        node("span", `Slug: ${item.slug} · 爽点数：${item.sliceCount}`, "muted"),
      );
      const openBtn = Object.assign(node("button", "签发 10 分钟预览票据并核验", "primary"), {
        type: "button",
      });
      openBtn.addEventListener("click", async () => {
        try {
          const detail = await api(`/v1/game-versions/${item.id}`);
          const ticket = await api(`/v1/game-versions/${item.id}/preview-tickets`, {
            method: "POST",
          });
          auditVersion = detail;
          auditTicket = ticket;
          verifiedSlices.clear();
          verifierBox.hidden = false;
          if (detail.climaxSlices?.[0]) mountAuditSlice(detail.climaxSlices[0]);
        } catch (err) {
          setBanner(`打开审核沙箱失败：${err.message}`, "error");
        }
      });
      card.append(openBtn);
      queueBox.append(card);
    }
  }

  verifySliceBtn.addEventListener("click", () => {
    if (!activeAuditSlice) return;
    verifiedSlices.add(activeAuditSlice.id);
    paintSliceTabs();
    setBanner(
      `已标记爽点「${activeAuditSlice.title}」核验通过（${verifiedSlices.size}/${auditVersion?.climaxSlices?.length || 0}）。`,
    );
  });

  async function submitDecision(decision) {
    if (!auditVersion) return;
    const reason =
      reasonInput.value.trim() || (decision === "approved" ? "爽点实机一致" : "爽点不符");
    try {
      const op = operationKey("game:review", {
        id: auditVersion.id,
        rev: auditVersion.revision,
        decision,
      });
      await api(`/v1/game-versions/${auditVersion.id}/review`, {
        method: "POST",
        key: op.key,
        body: {
          revision: auditVersion.revision,
          decision,
          reason,
          verifiedSliceIds: [...verifiedSlices],
        },
      });
      verifierBox.hidden = true;
      auditVideo.pause();
      auditVideo.removeAttribute("src");
      auditVideo.load();
      reviewBridge.resetSession();
      auditIframe = null;
      activeAuditSlice = null;
      auditTicket = null;
      liveHost.replaceChildren();
      auditVersion = null;
      setBanner(`审核决定（${decision}）已提交。`, "success");
      await onReviewed();
    } catch (err) {
      setBanner(`提交审核失败：${err.message}`, "error");
    }
  }

  approveBtn.addEventListener("click", () => void submitDecision("approved"));
  rejectBtn.addEventListener("click", () => void submitDecision("rejected"));

  async function refreshQueue() {
    try {
      const rev = await api("/v1/game-reviews");
      pendingReviews = rev.items || [];
    } catch {
      pendingReviews = [];
    }
    renderReviewQueue();
  }

  return { element: auditPanel, refreshQueue };
}
