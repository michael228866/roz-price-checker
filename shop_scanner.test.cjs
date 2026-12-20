const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { scanKeywordPages, pageLinkScript } = require("./shop_scanner.cjs");

function fixture(count = 31) {
  const pages = [Array.from({ length: Math.min(count, 30) }, (_, index) => ({
    shop: `Shop${index}`, itemName: "Stone", ssi: `SSI${index}`,
    specification: "spec", price: 100, quantity: 1,
    storeType: "販售", rowIndex: index
  }))];
  if (count > 30) pages.push(Array.from({ length: count - 30 }, (_, index) => ({
    shop: `Shop${index + 30}`, itemName: "Stone", ssi: `SSI${index + 30}`,
    specification: "spec", price: 100, quantity: 1,
    storeType: "販售", rowIndex: index
  })));
  let current = 0;
  const requested = [];
  const webContents = { executeJavaScript: async (script) => {
    if (script.includes("getClientRects")) return false;
    if (script.includes("return { started: true }")) {
      if (script.includes("const page = 2;")) {
        assert.ok(script.includes("const next = pageLink(page);"));
      }
      current = script.includes("const page = 2;") ? 1 : 0;
      return { started: true };
    }
    if (script.includes("const rows =")) return { output: pages[current],
      loading: false, activePage: current + 1,
      hasNextControl: current < pages.length - 1,
      serverId: "529", messageText: "" };
    return true;
  } };
  const captureSearch = async (_contents, _keyword, rowStart) => {
    requested.push(rowStart);
    const page = (rowStart - 1) / 30;
    return { arm() {}, close() {}, peek: () => ({ status: "ready",
      response: { items: pages[page], reportedCount: count } }) };
  };
  return { webContents, captureSearch, requested };
}

test("normal UI scanner collects page two and accepts identical settled DOM", async () => {
  const setup = fixture();
  const result = await scanKeywordPages(setup.webContents, "Stone", {
    captureSearch: setup.captureSearch, wait: async () => {},
    rowsMatch: () => true, enrichRows: (rows) => rows
  });
  assert.deepEqual(setup.requested, [1, 31]);
  assert.equal(result.items.length, 31);
  assert.equal(result.status, "COMPLETE");
});

test("nested item-name table does not shift price and quantity columns", async () => {
  const makeCell = (text) => ({ textContent: text });
  const nested = [makeCell(""), makeCell(""), makeCell("新星冠冕")];
  const cells = [makeCell("新星 03"), makeCell("新星冠冕"), makeCell(""),
    makeCell("4,388,888 Z"), makeCell("1"), makeCell("販售")];
  const row = {
    children: cells, textContent: "新星 03 新星冠冕 4,388,888 Z 1 販售",
    querySelector: () => ({ getAttribute: () => "SSI-1" }),
    querySelectorAll: () => [...cells, ...nested]
  };
  const document = {
    querySelectorAll: (selector) => selector === "#_tbody > tr" ? [row]
      : selector === "#_tbody tr" ? [row, { querySelectorAll: () => nested }] : [],
    querySelector: (selector) => selector === "#div_svr"
      ? { getAttribute: () => "529" } : null
  };
  const webContents = { executeJavaScript: async (script) => {
    if (script.includes("getClientRects")) return false;
    if (script.includes("return { started: true }")) return { started: true };
    return vm.runInNewContext(script, { document });
  } };
  const response = { errors: [], reportedCount: 1, items: [{
    shop: "新星 03", itemName: "新星冠冕", displayName: "新星冠冕",
    ssi: "SSI-1", price: 4388888, quantity: 1
  }] };
  const result = await scanKeywordPages(webContents, "新星", {
    wait: async () => {}, captureSearch: async () => ({
      arm() {}, close() {}, peek: () => ({ status: "ready", response })
    })
  });
  assert.equal(result.status, "COMPLETE");
  assert.equal(result.items[0].price, 4388888);
  assert.equal(result.items[0].quantity, 1);
});

test("mismatched response retains the first differing listing for diagnosis", async () => {
  const setup = fixture(1);
  const original = setup.webContents.executeJavaScript;
  setup.webContents.executeJavaScript = async (script) => {
    const result = await original(script);
    if (script.includes("const rows =")) result.output =
      [{ ...result.output[0], itemName: "Changed" }];
    return result;
  };
  await assert.rejects(scanKeywordPages(setup.webContents, "Stone", {
    captureSearch: setup.captureSearch, wait: async () => {},
    rowsMatch: () => false
  }), (error) => {
    assert.match(error.message, /搜尋回應與畫面資料不一致/);
    assert.equal(error.mismatch.visibleRows, 1);
    assert.equal(error.mismatch.firstVisibleDifference.itemName, "Changed");
    assert.equal(error.mismatch.firstUnmatchedResponse.itemName, "Stone");
    return true;
  });
});

test("visible verification pauses before sending a search", async () => {
  const setup = fixture(1);
  let captures = 0;
  setup.webContents.executeJavaScript = async (script) => {
    assert.ok(script.includes("getClientRects"));
    return true;
  };
  await assert.rejects(scanKeywordPages(setup.webContents, "Stone", {
    captureSearch: async () => { captures += 1; }
  }), /圖形驗證/);
  assert.equal(captures, 0);
});

test("closing the query window during capture setup prevents a search click", async () => {
  const setup = fixture(1);
  let active = true;
  let closed = false;
  let clicked = false;
  const original = setup.webContents.executeJavaScript;
  setup.webContents.executeJavaScript = async (script) => {
    if (script.includes("return { started: true }")) clicked = true;
    return original(script);
  };
  await assert.rejects(scanKeywordPages(setup.webContents, "Stone", {
    isActive: () => active,
    captureSearch: async () => {
      active = false;
      return { arm() {}, close() { closed = true; } };
    }
  }), /SCAN_CANCELLED/);
  assert.equal(clicked, false);
  assert.equal(closed, true);
});

test("final candidate receives only coordinates from its exact current listing", async () => {
  const setup = fixture(1);
  const target = { serverId: 529, keyword: "Stone",
    shop: "Shop0", itemName: "Stone", ssi: "SSI0", specification: "spec",
    price: 100, quantity: 1 };
  let lookups = 0;
  const result = await scanKeywordPages(setup.webContents, "Stone", {
    captureSearch: setup.captureSearch, wait: async () => {},
    rowsMatch: () => true, enrichRows: (rows) => rows,
    targets: [target], captureLocation: async () => {
      lookups += 1;
      return { mapName: "prontera", x: 162, y: 92,
        source: "shop_detail_response", confidence: "MATCHED_SHOP_DETAIL" };
    }
  });
  assert.equal(result.status, "COMPLETE");
  assert.equal(lookups, 1);
  assert.equal(target._confirmed, true);
  assert.equal(target.location.x, 162);
});

test("mismatched SSI cannot inherit another shop's location", async () => {
  const setup = fixture(1);
  const target = { serverId: 529, keyword: "Stone", shop: "Shop0",
    itemName: "Stone", ssi: "OTHER", specification: "spec",
    price: 100, quantity: 1 };
  let lookups = 0;
  await scanKeywordPages(setup.webContents, "Stone", {
    captureSearch: setup.captureSearch, wait: async () => {},
    rowsMatch: () => true, enrichRows: (rows) => rows,
    targets: [target], captureLocation: async () => { lookups += 1; return null; }
  });
  assert.equal(lookups, 0);
  assert.equal(target._confirmed, undefined);
});

test("a sold listing is not confirmed when its price or quantity changed", async () => {
  const setup = fixture(1);
  const target = { serverId: 529, keyword: "Stone", shop: "Shop0",
    itemName: "Stone", ssi: "SSI0", specification: "spec",
    price: 100, quantity: 2 };
  let lookups = 0;
  await scanKeywordPages(setup.webContents, "Stone", {
    captureSearch: setup.captureSearch, wait: async () => {},
    rowsMatch: () => true, enrichRows: (rows) => rows,
    targets: [target], captureLocation: async () => { lookups += 1; return null; }
  });
  assert.equal(lookups, 0);
  assert.equal(target._confirmed, undefined);
});

test("next page link is found in old and changed pagination markup", () => {
  const link = (attrs, text, inPagination = true) => ({ textContent: text,
    getAttribute: (name) => attrs[name] ?? null, closest: () => inPagination });
  const find = (links, page) => vm.runInNewContext(`${pageLinkScript}; pageLink(${page})`,
    { document: { querySelectorAll: () => links, querySelector: () => null }, String });
  const old = link({ onclick: "javascript:goPage(2)" }, "2");
  assert.equal(find([old], 2), old);
  const spaced = link({ onclick: "goPage( 2 );" }, "下一頁");
  assert.equal(find([spaced], 2), spaced);
  const href = link({ href: "javascript:goPage(3)" }, "»", false);
  assert.equal(find([href], 3), href);
  const numbered = link({}, "2");
  assert.equal(find([numbered], 2), numbered);
  assert.equal(find([link({ onclick: "goPage(12)" }, "12"), link({}, "2", false)], 2), undefined);
});

test("page turns wait for the configured query delay", async () => {
  const setup = fixture();
  const waits = [];
  await scanKeywordPages(setup.webContents, "Stone", {
    captureSearch: setup.captureSearch, wait: async (ms) => { waits.push(ms); },
    rowsMatch: () => true, enrichRows: (rows) => rows, pageDelayMs: () => 12345
  });
  assert.ok(waits.includes(12345));
  assert.ok(!waits.includes(3000));
});
