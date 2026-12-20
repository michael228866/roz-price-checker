const { SERVER_ID, listingKey } = require("./market.cjs");
const { collectPages } = require("./paginator.cjs");
const { captureShopResponse, captureShopLocation, enrichVisibleRows,
  matchesVisible, nameKey } = require("./capture.cjs");

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Injected into the page. Accepts any goPage(n) onclick/href format or a numbered link,
// because the exact markup changed on the live site; the caller still verifies the page.
const pageLinkScript = `const pageLink = (n) => Array.from(document.querySelectorAll(
    '.pagination a, a[onclick*="goPage"], a[href*="goPage"]')).find((link) =>
    ((link.getAttribute('onclick') || '') + (link.getAttribute('href') || ''))
      .split(' ').join('').includes('goPage(' + n + ')') ||
    (!!link.closest('.pagination') && link.textContent.trim() === String(n)));
  const paginationHtml = () => ((document.querySelector('.pagination') ||
    document.querySelector('[onclick*="goPage"]')?.parentElement)?.outerHTML || '').slice(0, 1500);`;

async function challengeVisible(webContents) {
  return webContents.executeJavaScript(`(() => {
    const visible = (element) => !!element && getComputedStyle(element).display !== 'none' &&
      getComputedStyle(element).visibility !== 'hidden' && element.getClientRects().length > 0;
    const dialogs = Array.from(document.querySelectorAll(
      '.swal2-popup, [role="dialog"], .modal.show, .modal.in')).filter(visible);
    if (dialogs.some((element) => /圖形驗證|驗證碼|安全驗證|人機驗證|請先登入/.test(element.textContent)))
      return true;
    return Array.from(document.querySelectorAll('iframe')).some((frame) => visible(frame) &&
      /captcha|recaptcha|hcaptcha|turnstile|驗證/i.test(
        [frame.src, frame.title, frame.id].join(' ')));
  })()`);
}

async function scanKeywordPages(webContents, keyword, { isActive = () => true,
  wait = pause, targets = [], runId = 0, maxPages = 20,
  onRequest = () => {}, onDiagnostic = () => {}, pageDelayMs = () => 3000,
  captureSearch = captureShopResponse, captureLocation = captureShopLocation,
  enrichRows = enrichVisibleRows, rowsMatch = matchesVisible } = {}) {
  return collectPages(async (pageNumber) => {
    if (!isActive()) throw new Error("SCAN_CANCELLED");
    if (pageNumber > 1) await wait(pageDelayMs());
    if (!isActive()) throw new Error("SCAN_CANCELLED");
    if (await challengeVisible(webContents)) throw new Error("查詢頁要求圖形驗證，請由使用者完成。");
    if (!isActive()) throw new Error("SCAN_CANCELLED");
    const capture = await captureSearch(webContents, keyword,
      (pageNumber - 1) * 30 + 1, onRequest);
    if (!capture) throw new Error("無法監聽官方查詢回應，已停止掃描。");
    try {
      if (!isActive()) throw new Error("SCAN_CANCELLED");
      capture.arm();
      let lastMismatch = null;
      const started = await webContents.executeJavaScript(`(() => {
        const page = ${pageNumber};
        const serverId = ${SERVER_ID};
        const server = document.querySelector('#div_svr');
        if (!server) return { error: '找不到伺服器選項。' };
        if (page === 1 && server.getAttribute('_val') !== String(serverId)) {
          const option = document.querySelector('.selectSrv li[value="' + serverId + '"]');
          if (!option) return { error: '找不到指定伺服器。' };
          server.click();
          option.click();
        }
        if (server.getAttribute('_val') !== String(serverId)) {
          return { error: '查詢頁目前不是 Server ID ' + serverId + '，已停止掃描。' };
        }
        const login = document.querySelector('#a_searchBtn');
        if (!login || login.textContent.includes('請先登入')) {
          return { error: '請先在查詢頁登入並完成網站驗證。' };
        }
        const tab = document.querySelector('#searchTab1');
        if (page === 1 && tab && !tab.checked) {
          document.querySelector('label[for="searchTab1"]')?.click();
        }
        if (tab && !tab.checked) return { error: '未切換至露天商店查詢。' };
        const input = document.querySelector('#txb_KeyWord');
        const body = document.querySelector('#_tbody');
        if (!input || !body) return { error: '找不到查詢欄位或結果區。' };
        window.__shopResultChanged = false;
        window.__shopResultObserver?.disconnect();
        window.__shopResultObserver = new MutationObserver(() => {
          window.__shopResultChanged = true;
        });
        window.__shopResultObserver.observe(body,
          { childList: true, subtree: true, characterData: true });
        const noResults = document.querySelector('#PoringCry1');
        if (noResults) window.__shopResultObserver.observe(noResults,
          { attributes: true, childList: true, subtree: true });
        if (page === 1) {
          input.value = ${JSON.stringify(keyword)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          const button = document.querySelector('#searchBtn');
          if (!button) return { error: '找不到查詢按鈕。' };
          button.click();
        } else {
          if (input.value !== ${JSON.stringify(keyword)}) {
            return { error: '分頁關鍵字與原搜尋不符。' };
          }
          ${pageLinkScript}
          const current = Number(document.querySelector('.pagination li.active a')?.textContent);
          const next = pageLink(page);
          if (current !== page - 1 || !next) {
            return { paginationUnavailable: true, current, paginationHtml: paginationHtml() };
          }
          next.click();
        }
        return { started: true };
      })()`);
      if (started?.paginationUnavailable) {
        onDiagnostic({ page: pageNumber, reason: "NEXT_PAGE_NOT_CLICKABLE",
          activePage: started.current, paginationHtml: started.paginationHtml });
        return { items: [], reportedCount: null, hasNext: null };
      }
      if (started?.error) throw new Error(started.error);
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await wait(500);
        if (!isActive()) throw new Error("SCAN_CANCELLED");
        if (await challengeVisible(webContents)) {
          throw new Error("查詢頁要求圖形驗證，請由使用者完成。");
        }
        const captured = capture.peek();
        if (captured.response?.rateLimited) {
          throw new Error("網站限制查詢（HTTP 403/429），掃描已停止。");
        }
        if (["ambiguous", "invalid"].includes(captured.status)) {
          throw new Error("查詢回應無法可靠配對，已停止掃描。");
        }
        const state = await webContents.executeJavaScript(`(() => {
          const page = ${pageNumber};
          ${pageLinkScript}
          const rows = Array.from(document.querySelectorAll('#_tbody > tr'));
          const output = rows.filter(row => row.children.length >= 6)
            .map((row, rowIndex) => {
              const cells = Array.from(row.children)
                .map(cell => cell.textContent.trim());
              return { rowIndex,
                ssi: row.querySelector('.shopName')?.getAttribute('SSI') || null,
                shop: cells[0], itemName: cells[1], slots: cells[2],
                price: Number(cells[3].replace(/[^0-9]/g, '')),
                quantity: Number(cells[4].replace(/[^0-9]/g, '')),
                storeType: cells[5] };
            });
          return { output,
            loading: rows.some(row => row.textContent.includes('請稍候')),
            activePage: Number(document.querySelector('.pagination li.active a')?.textContent),
            hasNextControl: !!pageLink(page + 1),
            paginationHtml: pageLink(page + 1) ? null : paginationHtml(),
            serverId: document.querySelector('#div_svr')?.getAttribute('_val'),
            messageText: document.querySelector('.swal2-html-container, .swal2-content')
              ?.textContent?.trim() || '' };
        })()`);
        if (captured.status === "ready" && !captured.response?.rateLimited) {
          const expected = captured.response?.items ?? [];
          const actual = state.output;
          const key = (row) => JSON.stringify([row.shop,
            nameKey(row.displayName ?? row.itemName), row.ssi, row.price, row.quantity]);
          const remaining = new Map();
          for (const row of expected) remaining.set(key(row), (remaining.get(key(row)) ?? 0) + 1);
          const firstDifferent = actual.find((row) => {
            const count = remaining.get(key(row)) ?? 0;
            if (!count) return true;
            remaining.set(key(row), count - 1);
            return false;
          });
          const firstUnmatched = expected.find((row) => (remaining.get(key(row)) ?? 0) > 0);
          lastMismatch = { visibleRows: actual.length, responseRows: expected.length,
            activePage: state.activePage, loading: state.loading,
            firstVisibleDifference: firstDifferent && {
              shop: firstDifferent.shop, itemName: firstDifferent.itemName,
              ssi: firstDifferent.ssi, price: firstDifferent.price,
              quantity: firstDifferent.quantity },
            firstUnmatchedResponse: firstUnmatched && {
              shop: firstUnmatched.shop,
              itemName: firstUnmatched.displayName ?? firstUnmatched.itemName,
              ssi: firstUnmatched.ssi, price: firstUnmatched.price,
              quantity: firstUnmatched.quantity } };
        }
        if (state.messageText && /登入|驗證|驗證碼/.test(state.messageText)) {
          throw new Error(`網站要求處理：${state.messageText}`);
        }
        if (state.serverId !== String(SERVER_ID)) {
          throw new Error(`查詢頁伺服器不是 ${SERVER_ID}，已停止掃描。`);
        }
        if (captured.status !== "ready" || state.loading ||
            (pageNumber > 1 && state.activePage !== pageNumber) ||
            !rowsMatch(state.output, captured.response)) continue;
        const visible = enrichRows(state.output, captured.response)
          .map((row) => ({ ...row, serverId: SERVER_ID, keyword,
            pageNumber, observationKey: row.ssi ? null :
              `${runId}:${keyword}:${pageNumber}:${row.rowIndex}` }));
        capture.close();
        for (const target of targets) {
          const matches = visible.filter((row) => row.ssi && row.ssi === target.ssi &&
            row.shop === target.shop && row.itemName === target.itemName &&
            row.price === target.price && row.quantity === target.quantity &&
            row.specification === target.specification &&
            listingKey(row) === listingKey(target));
          if (matches.length !== 1) continue;
          target._confirmed = true;
          const row = matches[0];
          try {
            const request = { rowIndex: row.rowIndex, ssi: row.ssi,
              shop: row.shop, itemName: row.itemName, price: row.price,
              quantity: row.quantity };
            target.location = await captureLocation(webContents,
              { ...row, serverId: SERVER_ID }, () => webContents.executeJavaScript(`(() => {
                const target = ${JSON.stringify(request)};
                const tr = document.querySelectorAll('#_tbody > tr')[target.rowIndex];
                const shop = tr?.querySelector('.shopName');
                const cells = tr ? Array.from(tr.children)
                  .map(td => td.textContent.trim()) : [];
                if (!shop || shop.getAttribute('SSI') !== target.ssi ||
                    cells[0] !== target.shop || cells[1] !== target.itemName ||
                    Number(cells[3].replace(/[^0-9]/g, '')) !== target.price ||
                    Number(cells[4].replace(/[^0-9]/g, '')) !== target.quantity) return false;
                shop.click();
                return true;
              })()`));
            await webContents.executeJavaScript(
              "document.querySelector('.popup__itemInfo .close')?.click()");
          } catch { target.location = null; }
        }
        const count = captured.response.reportedCount;
        if (count !== null && count > pageNumber * 30 && !state.hasNextControl) {
          onDiagnostic({ page: pageNumber, reason: "NEXT_PAGE_LINK_NOT_FOUND",
            reportedCount: count, activePage: state.activePage,
            paginationHtml: state.paginationHtml });
        }
        return { items: visible, reportedCount: count,
          hasNext: count === null ? null : count > pageNumber * 30
            ? (state.hasNextControl ? true : null) : false,
          countVerified: count !== null };
      }
      const captured = capture.peek();
      const error = new Error(`「${keyword}」第 ${pageNumber} 頁查詢逾時：` +
        (captured.status === "ready" ? "搜尋回應與畫面資料不一致" :
          "網站未完成這次查詢，請確認登入與驗證"));
      if (captured.status === "ready") error.mismatch = lastMismatch;
      throw error;
    } finally { capture.close(); }
  }, { maxPages });
}

module.exports = { scanKeywordPages, challengeVisible, pageLinkScript };
