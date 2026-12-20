const keywordsInput = document.querySelector("#keywords");
const ratioInput = document.querySelector("#ratio");
const includeHotInput = document.querySelector("#include-hot");
const includeCatalogInput = document.querySelector("#include-catalog");
const intervalInput = document.querySelector("#interval");
const maxPagesInput = document.querySelector("#max-pages");
const excludeInput = document.querySelector("#exclude-keywords");
const queryDelayInput = document.querySelector("#query-delay");
const cooldownInput = document.querySelector("#challenge-cooldown");
const startButton = document.querySelector("#start");
const resumeButton = document.querySelector("#resume");
const stopButton = document.querySelector("#stop");
const statusBox = document.querySelector("#status");
const resultsBox = document.querySelector("#results");
const lastScan = document.querySelector("#last-scan");
const lastSearch = document.querySelector("#last-search");
document.querySelector("#open-local-market").addEventListener("click", () =>
  window.shopAlert.openLocalMarket().catch((error) => setStatus(error.message, "error")));
document.querySelector("#import-market").addEventListener("click", async () => {
  const file = document.querySelector("#market-file").files[0];
  if (!file) { setStatus("請先選擇 CSV 或 JSON 檔案。", "error"); return; }
  try {
    const report = await window.shopAlert.importMarketFile({
      sourceId: document.querySelector("#market-source").value.trim(),
      authorizationReference: document.querySelector("#market-authorization").value.trim(),
      format: file.name.toLowerCase().endsWith(".json") ? "json" : "csv",
      content: await file.text()
    });
    setStatus(`匯入 ${report.inserted} 筆，拒絕 ${report.rejected} 筆。${report.duplicate ? "此檔案已匯入。" : ""}${report.errors.slice(0, 5).map((item) => ` 第 ${item.row} 列：${item.error}`).join("；")}`,
      report.rejected ? "error" : "success");
  } catch (error) { setStatus(error.message, "error"); }
});
document.querySelector("#retry-uncertain").addEventListener("click", async () => {
  try {
    const retried = await window.shopAlert.retryUncertainAlert(
      document.querySelector("#uncertain-alert-key").value.trim());
    setStatus(retried ? "已排入待送通知。可能重複發送，請先確認 Discord。" : "找不到不確定狀態的通知。",
      retried ? "success" : "error");
  } catch (error) { setStatus(error.message, "error"); }
});
const alertDialog = document.querySelector("#alert-dialog");
const alertItems = document.querySelector("#alert-items");

const defaultKeywords = ["物理魔晶石", "魔靈石", "靈幻石"];
const savedKeywords = localStorage.getItem("keywords");
const keywords = savedKeywords !== null
  ? savedKeywords.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)
  : [];
keywordsInput.value = [...new Set([...keywords, ...defaultKeywords])].join("\n");
ratioInput.value = localStorage.getItem("ratio") || "15";
includeHotInput.checked = localStorage.getItem("includeHotKeywords") === "true";
includeCatalogInput.checked = localStorage.getItem("includeCatalog") === "true";
intervalInput.value = localStorage.getItem("intervalMinutes") || "10";
maxPagesInput.value = localStorage.getItem("maxPages") || "20";
excludeInput.value = localStorage.getItem("excludedKeywords") ?? "服飾";
queryDelayInput.value = localStorage.getItem("queryDelaySeconds") || "15";
cooldownInput.value = localStorage.getItem("challengeCooldownMinutes") ?? "30";

function showMarketStatus(status) {
  const coverage = status.coverage;
  document.querySelector("#market-status").textContent =
    `已知商品 ${status.catalog} 筆 · 已存掛單 ${status.listings} 筆 · 待補座標 ${status.locationPending ?? 0} 筆 · 待送通知 ${status.pendingAlerts} 筆 · 最近掃描 ${status.lastRun?.status || "無"}`;
  if (coverage) document.querySelector("#market-status").textContent +=
    `・索引覆蓋 ${coverage.scanned ?? 0}/${coverage.known ?? 0}`;
  const pages = status.lastKeywordPages;
  if (pages?.status !== "COMPLETE") {
    document.querySelector("#market-status").textContent += pages
      ? `・「${pages.keyword}」部分掛單 ${pages.observedCount}/${pages.reportedCount ?? "?"}（未作完整行情）`
      : "";
  }
  const run = status.lastCompletedRun;
  lastScan.textContent = run?.finished_at
    ? `上次掃描：${new Date(run.finished_at).toLocaleString("zh-TW")}（${run.status === "COMPLETE" ? "完成" : "部分完成"}，${run.listings_parsed} 筆掛單）`
    : "上次掃描：尚無完成紀錄";
  const search = status.lastSearch;
  lastSearch.textContent = search?.searchedAt
    ? `最後一次搜尋：${new Date(search.searchedAt).toLocaleString("zh-TW")}（${search.keyword}）`
    : "最後一次搜尋：尚無紀錄";
}
window.shopAlert.marketStatus().then(showMarketStatus).catch((error) => setStatus(error.message, "error"));
window.shopAlert.onMarketStatus(showMarketStatus);
document.querySelector("#import-catalog").addEventListener("click", async () => {
  const file = document.querySelector("#catalog-file").files[0];
  if (!file) { setStatus("請先選取 CSV 檔案。", "error"); return; }
  try {
    const count = await window.shopAlert.importCatalog(await file.text());
    setStatus(`已匯入 ${count} 筆商品。`, "success");
  } catch (error) { setStatus(error.message, "error"); }
});
document.querySelector("#save-discord").addEventListener("click", async () => {
  try {
    await window.shopAlert.setDiscord(document.querySelector("#discord-webhook").value.trim());
    document.querySelector("#discord-webhook").value = "";
    setStatus("Discord Webhook 已加密儲存。", "success");
  } catch (error) { setStatus(error.message, "error"); }
});
document.querySelector("#clear-discord").addEventListener("click", async () => {
  try { await window.shopAlert.setDiscord(""); setStatus("Discord Webhook 已移除。", "success"); }
  catch (error) { setStatus(error.message, "error"); }
});

document.querySelector("#open-shop").addEventListener("click", () => window.shopAlert.openShop());
document.querySelector("#show-shop").addEventListener("click", () => window.shopAlert.showShop());
document.querySelector("#dismiss-alert").addEventListener("click", closeAlert);
document.querySelector("#confirm-alert").addEventListener("click", closeAlert);
alertDialog.addEventListener("click", (event) => {
  if (event.target === alertDialog) closeAlert();
});

startButton.addEventListener("click", async () => {
  const keywords = keywordsInput.value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  const ratio = Number(ratioInput.value) / 100;
  const includeHotKeywords = includeHotInput.checked;
  const includeCatalog = includeCatalogInput.checked;
  const intervalMinutes = Number(intervalInput.value);
  localStorage.setItem("keywords", keywordsInput.value);
  localStorage.setItem("ratio", ratioInput.value);
  localStorage.setItem("includeHotKeywords", String(includeHotKeywords));
  localStorage.setItem("includeCatalog", String(includeCatalog));
  const maxPages = Number(maxPagesInput.value);
  localStorage.setItem("intervalMinutes", String(intervalMinutes));
  localStorage.setItem("maxPages", String(maxPages));
  localStorage.setItem("excludedKeywords", excludeInput.value);
  const queryDelaySeconds = Number(queryDelayInput.value);
  localStorage.setItem("queryDelaySeconds", String(queryDelaySeconds));
  const challengeCooldownMinutes = Number(cooldownInput.value);
  localStorage.setItem("challengeCooldownMinutes", String(challengeCooldownMinutes));
  const excludedKeywords = excludeInput.value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  try {
    await window.shopAlert.startScanning({ keywords, ratio, includeHotKeywords, includeCatalog,
      intervalMinutes, maxPages, excludedKeywords, queryDelaySeconds, challengeCooldownMinutes });
  } catch (error) {
    setStatus(error.message, "error");
  }
});

stopButton.addEventListener("click", () => window.shopAlert.stopScanning());
resumeButton.addEventListener("click", async () => {
  try {
    await window.shopAlert.resumeScanning();
  } catch (error) {
    setStatus(error.message, "error");
  }
});

window.shopAlert.onStatus(({ message, state }) => setStatus(message, state));
window.shopAlert.onState((state) => {
  startButton.disabled = state === "running";
  resumeButton.hidden = state !== "paused";
  stopButton.disabled = state === "stopped";
});
window.shopAlert.onResults(({ candidates }) => {
  if (!candidates.length) return;
  resultsBox.classList.remove("empty");
  const cards = candidates.map((candidate) => {
    const article = document.createElement("article");
    article.className = "candidate";
    const title = document.createElement("strong");
    title.textContent = candidate.itemName;
    const detail = document.createElement("span");
    detail.textContent = `${candidate.price.toLocaleString()} Z／個 · 參考中位價 ${candidate.referencePrice.toLocaleString()} Z · ${candidate.shop}`;
    const meta = document.createElement("small");
    meta.textContent = `關鍵字「${candidate.keyword}」 · slot ${candidate.slots} · 數量 ${candidate.quantity}`;
    article.append(title, detail, meta, locationElement(candidate));
    return article;
  });
  resultsBox.prepend(...cards);
  showAlert(candidates);
});

function showAlert(candidates) {
  alertItems.replaceChildren(...candidates.map((candidate) => {
    const item = document.createElement("article");
    item.className = "alert-candidate";
    const name = document.createElement("strong");
    name.textContent = candidate.itemName;
    const price = document.createElement("span");
    price.textContent = `${candidate.price.toLocaleString()} Z／個`;
    const reference = document.createElement("small");
    reference.textContent = `參考中位價 ${candidate.referencePrice.toLocaleString()} Z · ${candidate.shop}`;
    item.append(name, price, reference, locationElement(candidate));
    return item;
  }));
  alertDialog.hidden = false;
  document.querySelector("#confirm-alert").focus();
}

function locationElement(candidate) {
  const container = document.createElement("div");
  const label = document.createElement("small");
  label.textContent = candidate.navigation
    ? `商店位置：${candidate.location.mapName} ${candidate.location.x}/${candidate.location.y}`
    : "商店位置：尚未取得商店位置";
  container.append(label);
  if (candidate.navigation) {
    const button = document.createElement("button");
    button.className = "secondary";
    button.type = "button";
    button.textContent = "複製導航指令";
    button.addEventListener("click", async () => {
      try {
        await window.shopAlert.copyNavigation(candidate.navigation);
        button.textContent = "已複製";
      } catch { setStatus("複製失敗，請手動複製導航指令。", "error"); }
    });
    container.append(" ", button);
  }
  return container;
}

function closeAlert() {
  alertDialog.hidden = true;
}

function setStatus(message, state) {
  statusBox.textContent = message;
  statusBox.className = `status ${state || "info"}`;
}
