const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MarketStore } = require("./store.cjs");

test("an interrupted Discord send becomes uncertain until manually retried", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-outbox-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const item = { serverId: 529, keyword: "item", shop: "shop", itemName: "item",
      specification: "spec", price: 10, quantity: 1, specComplete: true,
      storeType: "販售", ssi: "one", referencePrice: 100,
      sampleCount: 3, confidence: "MEDIUM", anomalyType: "POSSIBLE_MISSING_ZERO",
      ratio: 0.1, location: { mapName: "prontera", x: 100, y: 100,
        source: "shop_detail_response", confidence: "MATCHED_SHOP_DETAIL" } };
    store.saveObservations(store.startRun(), [item], [item], { scannedKeywords: ["item"] });
    const alertKey = store.pendingAlerts()[0].key;
    assert.equal(store.claimDelivery(alertKey), true);
    assert.equal(store.pendingAlerts().length, 0);
    store.markInterruptedDeliveries();
    assert.equal(store.db.prepare("SELECT delivery_status FROM price_alerts WHERE key=?").get(alertKey)
      .delivery_status, "uncertain");
    assert.equal(store.retryUncertainDelivery(alertKey), true);
    assert.equal(store.pendingAlerts().length, 1);
    assert.equal(store.claimDelivery(alertKey), true);
    store.markRateLimited(alertKey, new Date(Date.now() + 2500).toISOString());
    assert.equal(store.pendingAlerts().length, 0);
    assert.equal(store.db.prepare("SELECT attempts FROM price_alerts WHERE key=?").get(alertKey).attempts, 0);
    store.db.prepare("UPDATE price_alerts SET next_attempt_at=NULL WHERE key=?").run(alertKey);
    store.db.prepare("UPDATE active_listing_refs SET expires_at=?")
      .run("2020-01-01T00:00:00Z");
    assert.equal(store.pendingAlerts().length, 0);
    assert.equal(store.claimDelivery(alertKey), false);
    store.db.prepare("UPDATE price_alerts SET created_at=? WHERE key=?")
      .run("2020-01-01T00:00:00Z", alertKey);
    store.pendingAlerts();
    assert.equal(store.db.prepare("SELECT delivery_status FROM price_alerts WHERE key=?")
      .get(alertKey).delivery_status, "expired");
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("confirmed bargain without verified coordinates remains out of the Discord outbox", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-unknown-location-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const old = new Date(Date.now() - 120000).toISOString();
    store.db.prepare(`INSERT INTO listings (key, server_id, shop, item_name,
      specification, price, quantity, spec_complete, first_seen, last_seen)
      VALUES ('listing', 529, 'shop', 'item', 'spec', 10, 1, 1, ?, ?)`).run(old, old);
    store.db.prepare(`INSERT INTO price_alerts (key, listing_key, type, price,
      reference_price, confidence, created_at, delivery_status, location_status)
      VALUES ('alert', 'listing', 'POSSIBLE_MISSING_ZERO', 10, 100, 'HIGH', ?,
      'location_pending', 'LOCATION_PENDING')`).run(old);
    assert.equal(store.pendingAlerts().length, 0);
    assert.equal(store.db.prepare("SELECT location_status FROM price_alerts WHERE key='alert'").get()
      .location_status, "LOCATION_PENDING");
    assert.equal(store.claimDelivery("alert"), false);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("location found during second verification makes the alert sendable (main.cjs save order)", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-two-pass-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const item = { serverId: 529, keyword: "item", shop: "shop", itemName: "item",
      specification: "spec", price: 10, quantity: 1, specComplete: true,
      storeType: "販售", ssi: "one" };
    const runId = store.startRun();
    store.saveObservations(runId, [item], [], { scannedKeywords: ["item"] });
    const confirmed = { ...item, referencePrice: 100, sampleCount: 3, confidence: "MEDIUM",
      anomalyType: "POSSIBLE_MISSING_ZERO", ratio: 0.1, location: { mapName: "prontera",
        x: 100, y: 100, source: "shop_detail_response", confidence: "MATCHED_SHOP_DETAIL" } };
    store.saveObservations(runId, [], [confirmed], { maxAlertRatio: 0.15 });
    const [alert] = store.pendingAlerts();
    assert.equal(alert?.mapName, "prontera");
    assert.equal(store.claimDelivery(alert.key), true);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a pending alert whose location went stale expires even while the listing stays active", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-stale-location-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const item = { serverId: 529, keyword: "item", shop: "shop", itemName: "item",
      specification: "spec", price: 10, quantity: 1, specComplete: true, storeType: "販售",
      ssi: "one", referencePrice: 100, sampleCount: 3, confidence: "MEDIUM",
      anomalyType: "POSSIBLE_MISSING_ZERO", ratio: 0.1, location: { mapName: "prontera",
        x: 100, y: 100, source: "shop_detail_response", confidence: "MATCHED_SHOP_DETAIL" } };
    store.saveObservations(store.startRun(), [item], [item], { scannedKeywords: ["item"] });
    const [alert] = store.pendingAlerts();
    const old = new Date(Date.now() - 20 * 60000).toISOString();
    store.db.prepare("UPDATE listings SET location_verified_at=?").run(old);
    store.db.prepare("UPDATE price_alerts SET created_at=?").run(old);
    assert.equal(store.pendingAlerts().length, 0);
    assert.equal(store.db.prepare("SELECT delivery_status FROM price_alerts WHERE key=?")
      .get(alert.key).delivery_status, "expired");
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
