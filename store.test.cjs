const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MarketStore } = require("./store.cjs");
const { DatabaseSync } = require("node:sqlite");
const { fromVisibleRows } = require("./market.cjs");

test("stores catalog, observations and one alert per event", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-market-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    store.importCatalog([{ name: "Example", tier: "P0" }]);
    const item = fromVisibleRows([{ shop: "A", itemName: "Example", slots: "1",
      price: 100, quantity: 1, storeType: "販售" }], "Example")[0];
    const run = store.startRun();
    store.saveObservations(run, [item], []);
    assert.equal(store.saveVisibleAlerts([{ ...item, referencePrice: 1000 }]).length, 1);
    assert.equal(store.saveVisibleAlerts([{ ...item, referencePrice: 1000 }]).length, 0);
    store.finishRun(run, "PARTIAL", { attempted: 1, succeeded: 1, listings: 1 });
    assert.deepEqual({ catalog: store.status().catalog, listings: store.status().listings,
      pendingAlerts: store.status().pendingAlerts }, { catalog: 1, listings: 1, pendingAlerts: 0 });
    assert.equal(store.db.prepare(`SELECT delivery_status FROM price_alerts
      WHERE type='VISIBLE_PAGE_LOW_PRICE'`).get().delivery_status, "verification_pending");
    const second = store.startRun();
    store.saveObservations(second, [{ ...item, price: 90, quantity: 2 }], []);
    store.finishRun(second, "PARTIAL");
    assert.equal(store.status().listings, 1);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM listing_versions").get().count, 2);
    assert.equal(store.historicalReferences().length, 0); // Visible rows lack full specifications.
    store.markKeyword("Example", true);
    assert.equal(store.status().coverage.scanned, 1);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("P0 P1 P2 due keywords all receive slots and retry deadlines are respected", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-schedule-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    store.importCatalog(["P0", "P1", "P2"].flatMap((tier) =>
      Array.from({ length: 10 }, (_, index) => ({ name: `${tier}-${index}`, tier }))));
    const due = store.dueCatalog(20);
    assert.equal(due.length, 20);
    assert.deepEqual(new Set(due.map((item) => item.tier)), new Set(["P0", "P1", "P2"]));
    const run = store.startRun();
    const item = fromVisibleRows([{ shop: "A", itemName: "Example", slots: "1",
      price: 100, quantity: 1, storeType: "販售" }], "Example")[0];
    store.saveObservations(run, [item], []);
    const [alert] = store.saveVisibleAlerts([{ ...item, referencePrice: 1000 }]);
    store.markDelivery(alert.alertKey, "pending", "HTTP_429",
      new Date(Date.now() + 60000).toISOString(), false);
    assert.equal(store.pendingAlerts().length, 0);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("alert location is a per-event snapshot and never borrows a previous position", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-location-"));
  const filename = path.join(directory, "market.sqlite");
  const store = new MarketStore(filename);
  try {
    const base = { serverId: 529, shop: "Same Name", itemName: "Sword",
      specification: "full-spec", specComplete: true, storeType: "販售",
      price: 100, quantity: 1 };
    const save = (location) => {
      const item = { ...base, location };
      return store.saveObservations(store.startRun(), [item], [{ ...item,
        referencePrice: 1000, sampleCount: 3, confidence: "MEDIUM",
        anomalyType: "POSSIBLE_MISSING_ZERO", ratio: 0.1 }]);
    };
    assert.equal(save({ mapName: "prontera", x: 162, y: 92,
      source: "shop_detail_response", confidence: "MATCHED_SHOP_DETAIL" }).length, 1);
    assert.equal(save({ mapName: "prontera", x: 120, y: 80,
      source: "shop_detail_response", confidence: "MATCHED_SHOP_DETAIL" }).length, 0);
    assert.equal(save({ mapName: "prontera", x: 1, y: 1,
      source: "unconfirmed", confidence: "LOW" }).length, 0);
    const alerts = store.db.prepare(`SELECT location_map AS mapName, location_x AS x,
      location_y AS y FROM price_alerts`).all();
    assert.deepEqual(alerts.map((alert) => [alert.mapName, alert.x, alert.y]),
      [["prontera", 162, 92]]);
    assert.equal(store.pendingAlerts().length, 0);
    const historicalLocation = store.db.prepare(`SELECT location_map, location_x,
      location_y, location_verified_at, location_version_key FROM listings LIMIT 1`).get();
    assert.deepEqual([historicalLocation.location_map, historicalLocation.location_x,
      historicalLocation.location_y], ["prontera", 120, 80]);
    assert.ok(historicalLocation.location_verified_at);
    assert.ok(historicalLocation.location_version_key);
  } finally {
    store.close();
  }
  const reopened = new MarketStore(filename);
  try { assert.equal(reopened.db.prepare("SELECT COUNT(*) AS count FROM price_alerts").get().count, 1); }
  finally {
    reopened.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy SQLite rows survive the additive location migration", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-legacy-"));
  const filename = path.join(directory, "market.sqlite");
  const legacy = new DatabaseSync(filename);
  legacy.exec(`CREATE TABLE listings (
    key TEXT PRIMARY KEY, server_id INTEGER NOT NULL, shop TEXT NOT NULL,
    item_name TEXT NOT NULL, specification TEXT NOT NULL, price INTEGER NOT NULL,
    quantity INTEGER NOT NULL, spec_complete INTEGER NOT NULL,
    first_seen TEXT NOT NULL, last_seen TEXT NOT NULL);
    CREATE TABLE price_alerts (
    key TEXT PRIMARY KEY, listing_key TEXT NOT NULL REFERENCES listings(key),
    type TEXT NOT NULL, price INTEGER NOT NULL, reference_price REAL NOT NULL,
    confidence TEXT NOT NULL, created_at TEXT NOT NULL,
    delivery_status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT, next_attempt_at TEXT);
    INSERT INTO listings VALUES ('old', 529, 'Shop', 'Sword', 'spec', 100, 1, 1, '2026', '2026');
    INSERT INTO price_alerts (key, listing_key, type, price, reference_price,
      confidence, created_at) VALUES ('alert', 'old', 'LOW', 100, 1000, 'MEDIUM', '2026');`);
  legacy.close();
  const store = new MarketStore(filename);
  try {
    assert.equal(store.status().listings, 1);
    assert.equal(store.pendingAlerts().length, 0);
    assert.equal(store.db.prepare("SELECT key FROM price_alerts").get().key, "alert");
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("coordinates do not create a second event for an unchanged price", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-event-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const base = { serverId: 529, shop: "Shop", ssi: "one", itemName: "Sword",
      specification: "full", specComplete: true, storeType: "販售",
      price: 100, quantity: 1, referencePrice: 1000, sampleCount: 3,
      confidence: "MEDIUM", anomalyType: "POSSIBLE_MISSING_ZERO", ratio: 0.1 };
    assert.equal(store.saveObservations(store.startRun(), [base], [base]).length, 1);
    const located = { ...base, location: { mapName: "prontera", x: 1, y: 2,
      source: "shop_detail_response", confidence: "MATCHED_SHOP_DETAIL" } };
    assert.equal(store.saveObservations(store.startRun(), [located], [located]).length, 0);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects observations from another server", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-server-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const item = { serverId: 999, shop: "Shop", itemName: "Sword",
      specification: "full", specComplete: true, storeType: "販售",
      price: 100, quantity: 1 };
    assert.throws(() => store.saveObservations(store.startRun(), [item], []), /529/);
    assert.equal(store.status().listings, 0);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("old asking snapshots are archival data, not active market references", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-active-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const item = { serverId: 529, shop: "Shop", ssi: "one", itemName: "Sword",
      specification: "full", specComplete: true, storeType: "販售",
      price: 1000, quantity: 1 };
    const run = store.startRun();
    store.saveObservations(run, [item], []);
    assert.equal(store.historicalReferences()[0].marketKind, "ASK_HISTORY");
    assert.equal(store.activeReferences(new Date(Date.now() + 16 * 60000)).length, 0);
    assert.equal(store.transactionReferences().length, 0);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("last finished scan remains available while another scan starts and after reopening", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-scan-time-"));
  const filename = path.join(directory, "market.sqlite");
  const store = new MarketStore(filename);
  try {
    const first = store.startRun();
    store.finishRun(first, "COMPLETE", { listings: 7 });
    const finishedAt = store.status().lastCompletedRun.finished_at;
    store.startRun();
    assert.equal(store.status().lastCompletedRun.finished_at, finishedAt);
    assert.equal(store.status().lastCompletedRun.listings_parsed, 7);
    store.close();
    const reopened = new MarketStore(filename);
    try { assert.equal(reopened.status().lastCompletedRun.finished_at, finishedAt); }
    finally { reopened.close(); }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("last search time persists even when the scan stops during verification", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-last-search-"));
  const filename = path.join(directory, "market.sqlite");
  const store = new MarketStore(filename);
  try {
    const run = store.startRun();
    store.markSearchAttempt(run, "物理魔晶石");
    store.finishRun(run, "CHALLENGE_REQUIRED");
    assert.equal(store.status().lastSearch.keyword, "物理魔晶石");
    assert.ok(Number.isFinite(Date.parse(store.status().lastSearch.searchedAt)));
    store.close();
    const reopened = new MarketStore(filename);
    try { assert.equal(reopened.status().lastSearch.keyword, "物理魔晶石"); }
    finally { reopened.close(); }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("partial listings remain recent observations, never current verified asks", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-partial-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const item = { serverId: 529, keyword: "Stone", shop: "Shop", ssi: "ssi-1",
      itemName: "Stone", specification: "full", specComplete: true,
      storeType: "販售", price: 100, quantity: 1 };
    const run = store.startRun();
    store.recordKeywordPages(run, "Stone", { status: "PARTIAL", items: Array(600),
      reportedCount: 900, pageCount: 20 });
    store.saveObservations(run, [item], [], { scannedKeywords: [] });
    assert.equal(store.status().listings, 1);
    assert.equal(store.activeReferences().length, 0);
    assert.equal(store.recentReferences()[0].marketKind, "RECENT_ASK");
    assert.equal(store.recentReferences()[0].observationQuality, "PARTIAL_PAGESET");
    assert.deepEqual([store.status().lastKeywordPages.observedCount,
      store.status().lastKeywordPages.reportedCount], [600, 900]);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("location pending retries once and never duplicates the Discord event", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-pending-location-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const item = { serverId: 529, keyword: "Stone", shop: "Shop", ssi: "ssi-1",
      itemName: "Stone", specification: "full", specComplete: true,
      storeType: "販售", price: 100, quantity: 1,
      referencePrice: 1000, sampleCount: 5, confidence: "HIGH",
      anomalyType: "POSSIBLE_MISSING_ZERO", ratio: 0.1 };
    const first = store.startRun();
    store.saveObservations(first, [item], [item], { scannedKeywords: ["Stone"] });
    assert.equal(store.pendingAlerts().length, 0);
    assert.equal(store.locationPendingAlerts().length, 1);
    assert.equal(store.unseenCandidates([item]).length, 1);
    const located = { ...item, location: { mapName: "prontera", x: 162, y: 92,
      source: "shop_detail_response", confidence: "MATCHED_SHOP_DETAIL" } };
    assert.equal(store.saveObservations(store.startRun(), [located], [located],
      { scannedKeywords: ["Stone"] }).length, 0);
    assert.equal(store.locationPendingAlerts().length, 0);
    assert.equal(store.pendingAlerts().length, 1);
    store.markDelivery(store.pendingAlerts()[0].key, "sent");
    store.saveObservations(store.startRun(), [located], [located]);
    assert.equal(store.pendingAlerts().length, 0);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a sold listing removed during verification stays out of active references", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-sold-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const item = { serverId: 529, keyword: "Stone", shop: "Shop", ssi: "ssi-1",
      itemName: "Stone", specification: "full", specComplete: true,
      storeType: "販售", price: 100, quantity: 1 };
    const run = store.startRun();
    store.saveObservations(run, [item], [], { scannedKeywords: ["Stone"] });
    assert.equal(store.activeReferences().length, 1);
    store.markListingUnavailable(item);
    store.saveObservations(run, [], [], {});
    assert.equal(store.activeReferences().length, 0);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a newer partial observation revokes an outdated active asking price", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-price-change-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const item = { serverId: 529, keyword: "Stone", shop: "Shop", ssi: "ssi-1",
      itemName: "Stone", specification: "full", specComplete: true,
      storeType: "販售", price: 100, quantity: 1 };
    store.saveObservations(store.startRun(), [item], [],
      { scannedKeywords: ["Stone"] });
    assert.equal(store.activeReferences()[0].price, 100);
    store.saveObservations(store.startRun(), [{ ...item, price: 120 }], [],
      { scannedKeywords: [] });
    assert.equal(store.activeReferences().length, 0);
    assert.ok(store.recentReferences().some((entry) =>
      entry.price === 120 && entry.observationQuality === "PARTIAL_PAGESET"));
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("online SQLite backup keeps migrated rows and refuses to overwrite an existing backup", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-backup-"));
  const filename = path.join(directory, "market.sqlite");
  const destination = path.join(directory, "backup.sqlite");
  const store = new MarketStore(filename);
  try {
    store.importCatalog([{ name: "Stone", tier: "P0" }]);
    await store.backupTo(destination);
    await assert.rejects(store.backupTo(destination), /already exists/);
    const backup = new MarketStore(destination);
    try {
      assert.equal(backup.status().catalog, 1);
      assert.equal(backup.db.prepare("SELECT MAX(version) AS version FROM schema_migrations")
        .get().version, 3);
    } finally { backup.close(); }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("complete UI observation without observedAt enters watchlist without an SQLite binding error", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-ui-watchlist-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const base = { serverId: 529, keyword: "Stone", itemName: "Stone",
      specification: "complete-spec", specComplete: true, storeType: "販售", quantity: 1 };
    const references = [1, 2, 3].map((index) => ({ ...base,
      shop: `seller-${index}`, ssi: `seller-${index}`, price: 1000 }));
    const bargain = { ...base, shop: "bargain", ssi: "bargain", price: 100 };
    store.saveObservations(store.startRun(), [...references, bargain], [],
      { scannedKeywords: ["Stone"] });
    assert.equal(store.recordWatchlist([bargain], "gnjoy-ui", 0.15), 1);
    const watch = store.db.prepare(`SELECT observed_at AS observedAt, reference_price AS median,
      sample_count AS sellers FROM price_watchlist`).get();
    assert.ok(Number.isFinite(Date.parse(watch.observedAt)));
    assert.equal(watch.median, 1000);
    assert.equal(watch.sellers, 3);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("failed schema migration rolls back added tables and keeps legacy listings", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-migration-rollback-"));
  const filename = path.join(directory, "market.sqlite");
  const legacy = new DatabaseSync(filename);
  legacy.exec(`CREATE TABLE listings (key TEXT PRIMARY KEY, server_id INTEGER,
    shop TEXT, item_name TEXT, specification TEXT, price INTEGER, quantity INTEGER,
    spec_complete INTEGER, first_seen TEXT, last_seen TEXT);
    INSERT INTO listings VALUES ('old', 529, 'Shop', 'Stone', 'spec', 100, 1, 1, 'old', 'old');
    CREATE VIEW schema_migrations AS SELECT 1 AS version, 'old' AS applied_at;`);
  legacy.close();
  try {
    assert.throws(() => new MarketStore(filename));
    const db = new DatabaseSync(filename);
    try {
      assert.equal(db.prepare("SELECT price FROM listings WHERE key='old'").get().price, 100);
      assert.equal(db.prepare("PRAGMA table_info(listings)").all()
        .some((column) => column.name === "location_verified_at"), false);
      assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
        WHERE name='observation_events'`).get().count, 0);
    } finally { db.close(); }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
