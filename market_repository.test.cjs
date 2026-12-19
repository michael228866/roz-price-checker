const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { MarketStore } = require("./store.cjs");
const { MarketRepository } = require("./market_repository.cjs");
const { AuthorizedFileAdapter } = require("./source_import.cjs");

test("item search separates active, recent, and historical asks by complete specification", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-prices-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const db = store.db;
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 2 * 86400000).toISOString();
    const spec = "a".repeat(64);
    const incomplete = "b".repeat(64);
    const listing = db.prepare(`INSERT INTO listings (key, server_id, shop, item_name,
      specification, price, quantity, spec_complete, first_seen, last_seen)
      VALUES (?, 529, ?, '魔靈石', ?, ?, 1, ?, ?, ?)`);
    const version = db.prepare(`INSERT INTO listing_versions (key, listing_key, server_id,
      shop, item_name, specification, price, quantity, spec_complete, first_seen, last_seen)
      VALUES (?, ?, 529, ?, '魔靈石', ?, ?, 1, ?, ?, ?)`);
    for (const [key, price, at, complete, fingerprint] of [
      ["old", 10, old, 1, spec], ["recent", 200, now, 1, spec],
      ["active", 150, now, 1, spec], ["partial", 1, now, 0, incomplete]
    ]) {
      listing.run(key, key, fingerprint, price, complete, at, at);
      version.run(`${key}-v`, key, key, fingerprint, price, complete, at, at);
    }
    db.prepare(`INSERT INTO active_listing_refs VALUES ('keyword', 'active', 'active-v', ?)`)
      .run(new Date(Date.now() + 600000).toISOString());
    const repo = new MarketRepository(store);
    const result = repo.items(new URLSearchParams({ q: "魔靈石", limit: "1" }));
    assert.equal(result.total, 2);
    const second = repo.items(new URLSearchParams({ q: "魔靈石", cursor: result.nextCursor }));
    const complete = [...result.items, ...second.items].find((row) => row.specComplete);
    const partial = [...result.items, ...second.items].find((row) => !row.specComplete);
    assert.equal(complete.activeObservedLowestPrice, 150);
    assert.equal(complete.recentObservedLowestPrice, 150);
    assert.equal(complete.historicalLowestAsk, 10);
    assert.equal(complete.independentSellerCount, 1);
    assert.equal(complete.freshnessStatus, "VERIFIED_ACTIVE_OBSERVATION");
    assert.equal(complete.observationQuality, "COMPLETE_SPEC");
    assert.equal(partial.activeObservedLowestPrice, null);
    assert.equal(partial.observationQuality, "INCOMPLETE_SPEC");
    db.prepare("DELETE FROM active_listing_refs").run();
    const recent = repo.items(new URLSearchParams({ q: "魔靈石" })).items.find((row) => row.specComplete);
    assert.equal(recent.freshnessStatus, "RECENT_OBSERVATION");
    assert.equal(recent.activeObservedLowestPrice, null);
    assert.equal(recent.independentSellerCount, 2);
    db.prepare("UPDATE listings SET last_seen=? WHERE spec_complete=1").run(old);
    const stale = repo.items(new URLSearchParams({ q: "魔靈石" })).items.find((row) => row.specComplete);
    assert.equal(stale.freshnessStatus, "STALE_OBSERVATION");
    assert.equal(stale.recentObservedLowestPrice, null);
    db.prepare(`INSERT INTO price_alerts (key, listing_key, type, price,
      reference_price, confidence, created_at) VALUES ('alert', 'active',
      'POSSIBLE_MISSING_ZERO', 150, 1000, 'MEDIUM', ?)`).run(now);
    assert.equal(repo.alerts(new URLSearchParams("q=魔靈石&status=pending")).total, 1);
    assert.equal(repo.alerts(new URLSearchParams("q=魔靈石&status=sent")).total, 0);
    assert.equal(repo.alerts(new URLSearchParams("q=other")).total, 0);
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("searching one thousand products stays bounded and paginates in price order", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-search-load-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const insert = store.db.prepare(`INSERT INTO listings (key, server_id, shop,
      item_name, specification, price, quantity, spec_complete, first_seen, last_seen)
      VALUES (?, 529, ?, ?, ?, ?, 1, 1, ?, ?)`);
    const old = new Date(Date.now() - 86400000).toISOString();
    store.db.exec("BEGIN");
    for (let index = 0; index < 1000; index++) {
      insert.run(`key-${index}`, `shop-${index}`, `Item-${index}`,
        index.toString(16).padStart(64, "0"), 1000 - index, old, old);
    }
    store.db.exec("COMMIT");
    const repository = new MarketRepository(store);
    const started = performance.now();
    const first = repository.items(new URLSearchParams("q=Item&limit=25"));
    const second = repository.items(new URLSearchParams(`q=Item&limit=25&cursor=${first.nextCursor}`));
    assert.equal(first.total, 1000);
    assert.equal(first.items[0].historicalLowestAsk, 1);
    assert.equal(second.items[0].historicalLowestAsk, 26);
    assert.ok(performance.now() - started < 5000, "one thousand local products should query within five seconds");
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("verified location survives empty observations but expires and disappears when listing is unavailable", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-location-state-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const id = "c".repeat(64);
    const item = { serverId: 529, keyword: "Stone", shop: "Shop", itemName: "Stone",
      specification: id, price: 100, quantity: 1, specComplete: true,
      storeType: "販售", ssi: "one" };
    const save = (location) => store.saveObservations(store.startRun(), [{ ...item, location }], [],
      { scannedKeywords: ["Stone"] });
    const repo = new MarketRepository(store);
    const view = () => repo.listings(id, new URLSearchParams()).items[0];
    save({ mapName: "prontera", x: 100, y: 100, source: "shop_detail_response",
      confidence: "MATCHED_SHOP_DETAIL" });
    assert.equal(view().navigation, "/navi prontera 100/100");
    save(null);
    assert.equal(view().navigation, "/navi prontera 100/100");
    assert.equal(store.db.prepare("SELECT location_map FROM listings").get().location_map, "prontera");
    save({ mapName: "prontera", x: 120, y: 90, source: "shop_detail_response",
      confidence: "MATCHED_SHOP_DETAIL" });
    assert.equal(view().navigation, "/navi prontera 120/90");
    store.db.prepare("UPDATE listings SET location_verified_at=?").run("2020-01-01T00:00:00Z");
    assert.equal(view().navigation, null);
    store.markListingUnavailable(item);
    assert.equal(view().state, "RECENT_OBSERVATION");
    assert.equal(view().navigation, null);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("history uses observation time, reports daily median, and separates asking from sales", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-history-time-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const adapter = new AuthorizedFileAdapter("user-file", "licensed export");
    const observedAt = new Date(Date.now() - 2 * 86400000).toISOString();
    const common = { serverId: 529, sourceId: "user-file", itemName: "Stone",
      shop: "Shop", price: 100, quantity: 1, storeType: "販售",
      itemRefining: 0, ItemGradeLevel: 0, DefaultSlotCount: 0,
      slot_1: "0", slot_2: "0", slot_3: "0", slot_4: "0",
      RandomOpt1: "0", RandomOpt2: "0", RandomOpt3: "0",
      RandomOpt4: "0", RandomOpt5: "0", observedAt };
    const batch = adapter.fetchOrImport(JSON.stringify([
      { ...common, sourceListingId: "one" },
      { ...common, sourceListingId: "two", shop: "Second", price: 300 }
    ]), "json");
    store.importSourceObservations(adapter, batch);
    const id = batch.valid[0].specification;
    const repository = new MarketRepository(store);
    assert.equal(repository.history(id, "1d").asks.length, 0);
    const history = repository.history(id, "7d");
    assert.equal(history.asks.length, 1);
    assert.equal(history.asks[0].lowestAsk, 100);
    assert.equal(history.asks[0].medianAsk, 200);
    assert.equal(history.asks[0].independentSellers, 2);
    assert.deepEqual(history.asks[0].sources, ["user-file"]);
    assert.equal(history.sales.length, 0);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
