const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MarketStore } = require("./store.cjs");
const { MarketRepository } = require("./market_repository.cjs");
const { AuthorizedFileAdapter, OfficialApiAdapter, MockOfficialApiAdapter } = require("./source_import.cjs");
const { analyze } = require("./market.cjs");

const base = { serverId: 529, itemName: "魔靈石", shop: "甲店", price: 100,
  quantity: 1, storeType: "販售", itemRefining: 0, ItemGradeLevel: 0,
  DefaultSlotCount: 0, slot_1: "0", slot_2: "0", slot_3: "0", slot_4: "0",
  RandomOpt1: "0", RandomOpt2: "0", RandomOpt3: "0", RandomOpt4: "0", RandomOpt5: "0",
  mapName: "prontera", xPos: 100, yPos: 100,
  // Relative date: history only returns the last 30 days, so a fixed date fails as time passes.
  observedAt: new Date(Date.now() - 86400000).toISOString(),
  sourceListingId: "one", sourceId: "user-file" };

test("authorized JSON and CSV imports preserve provenance, reject bad rows and deduplicate files", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-import-"));
  const filename = path.join(directory, "market.sqlite");
  const store = new MarketStore(filename);
  try {
    const adapter = new AuthorizedFileAdapter("user-file", "user-owned export");
    const json = JSON.stringify([base, { ...base, serverId: 1, sourceListingId: "bad" }]);
    const batch = adapter.fetchOrImport(json, "json");
    assert.equal(batch.valid.length, 1);
    assert.equal(batch.errors.length, 1);
    assert.equal(store.importSourceObservations(adapter, batch).inserted, 1);
    assert.equal(store.importSourceObservations(adapter, batch).duplicate, true);
    const csv = Object.keys(base).join(",") + "\n" + Object.values({ ...base,
      sourceListingId: "two", price: 90 }).join(",") + "\n";
    assert.equal(store.importSourceObservations(adapter,
      adapter.fetchOrImport(csv, "csv")).inserted, 1);
    const repository = new MarketRepository(store);
    const items = repository.items(new URLSearchParams("q=魔靈石"));
    assert.equal(items.total, 1);
    const listings = repository.listings(items.items[0].id, new URLSearchParams());
    assert.equal(listings.total, 2);
    assert.ok(listings.items.every((item) => item.source === "user-file" &&
      !item.navigation && item.state !== "VERIFIED_ACTIVE_OBSERVATION"));
    assert.equal(repository.sources().find((source) => source.id === "official-api").enabled, 0);
    const fileSource = repository.sources().find((source) => source.id === "user-file");
    assert.equal(fileSource.authorizationStatus, "USER_DECLARED");
    assert.equal(fileSource.supportsActiveListingVerification, false);
    assert.equal(adapter.reportStatus().authorizationStatus, "USER_DECLARED");
    for (const reserved of ["gnjoy-ui", "official-api", "discord-outbox"]) {
      assert.throws(() => new AuthorizedFileAdapter(reserved, "claimed").validateConfiguration());
    }
    assert.throws(() => new OfficialApiAdapter().fetchOrImport(), /AUTHORIZATION_REQUIRED/);
    assert.equal(new MockOfficialApiAdapter([{ ...base,
      sourceId: "official-api" }]).fetchOrImport().length, 1);
    store.close();
    const reopened = new MarketStore(filename);
    assert.equal(new MarketRepository(reopened).items(new URLSearchParams()).total, 1);
    reopened.close();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("low imported asking price becomes watchlist without a Discord alert", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-watchlist-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const adapter = new AuthorizedFileAdapter("user-file", "user-owned export");
    const imported = adapter.fetchOrImport(JSON.stringify([{ ...base,
      observedAt: new Date().toISOString() }]), "json");
    const spec = imported.valid[0].specification;
    const runId = store.startRun();
    store.saveObservations(runId, [1, 2, 3].map((number) => ({
      serverId: 529, keyword: "魔靈石", itemName: "魔靈石", shop: `賣家${number}`,
      price: 1000, quantity: 1, storeType: "販售", specification: spec,
      specComplete: true, ssi: `seller-${number}`
    })), [], { scannedKeywords: ["魔靈石"] });
    const report = store.importSourceObservations(adapter, imported);
    assert.equal(report.watchlist, 1);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM price_watchlist").get().count, 1);
    const signal = store.db.prepare(`SELECT reference_price AS median, sample_count AS sellers
      FROM price_watchlist`).get();
    assert.equal(signal.median, 1000);
    assert.equal(signal.sellers, 3);
    const full = analyze(imported.valid, store.activeReferences(), [],
      { includeItemsAsReferences: false })[0];
    assert.equal(signal.median, full.referencePrice);
    assert.equal(signal.sellers, full.sampleCount);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM price_alerts").get().count, 0);
    assert.equal(store.db.prepare("SELECT records_inserted FROM sync_jobs").get().records_inserted, 1);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a thousand imported observations analyze only affected specifications", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-incremental-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const adapter = new AuthorizedFileAdapter("user-file", "licensed export");
    const observedAt = new Date().toISOString();
    const rows = Array.from({ length: 1000 }, (_, index) => ({ ...base,
      itemName: `Item-${index}`, sourceListingId: `listing-${index}`, observedAt }));
    const batch = adapter.fetchOrImport(JSON.stringify(rows), "json");
    assert.equal(batch.valid.length, 1000);
    const original = store.activeReferences.bind(store);
    let checkedSpecifications;
    store.activeReferences = (now, specifications) => {
      checkedSpecifications = specifications;
      return original(now, specifications);
    };
    const started = Date.now();
    assert.equal(store.importSourceObservations(adapter, batch).inserted, 1000);
    assert.equal(checkedSpecifications.length, 1000);
    assert.ok(Date.now() - started < 10000, "one thousand observations should finish in ten seconds");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM price_alerts").get().count, 0);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("older import cannot replace the latest asking price and malformed coordinates are rejected", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-import-order-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const adapter = new AuthorizedFileAdapter("user-file", "user-owned export");
    const recent = adapter.fetchOrImport(JSON.stringify([{ ...base,
      observedAt: "2026-10-14T00:00:00Z", price: 200 }]), "json");
    store.importSourceObservations(adapter, recent);
    const old = adapter.fetchOrImport(JSON.stringify([{ ...base,
      observedAt: "2026-10-13T00:00:00Z", price: 100 }]), "json");
    store.importSourceObservations(adapter, old);
    assert.equal(store.db.prepare("SELECT price FROM listings WHERE key=?")
      .get(recent.valid[0].listingKey).price, 200);
    const bad = adapter.fetchOrImport(JSON.stringify([{ ...base, xPos: "wrong" }]), "json");
    assert.equal(bad.valid.length, 0);
    assert.equal(bad.errors.length, 1);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("older low observation cannot replace a newer watchlist candidate", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-watch-order-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const adapter = new AuthorizedFileAdapter("user-file", "licensed export");
    const currentAt = new Date().toISOString();
    const earlierAt = new Date(Date.now() - 60000).toISOString();
    const current = adapter.fetchOrImport(JSON.stringify([{ ...base,
      observedAt: currentAt, price: 100 }]), "json");
    const spec = current.valid[0].specification;
    store.saveObservations(store.startRun(), [1, 2, 3].map((index) => ({
      serverId: 529, keyword: "魔靈石", itemName: "魔靈石", shop: `seller-${index}`,
      price: 1000, quantity: 1, storeType: "販售", specification: spec,
      specComplete: true, ssi: `seller-${index}`
    })), [], { scannedKeywords: ["魔靈石"] });
    assert.equal(store.importSourceObservations(adapter, current).watchlist, 1);
    const older = adapter.fetchOrImport(JSON.stringify([{ ...base,
      observedAt: earlierAt, price: 50 }]), "json");
    assert.equal(store.importSourceObservations(adapter, older).watchlist, 0);
    assert.deepEqual(store.db.prepare("SELECT price, status FROM price_watchlist").all()
      .map((row) => [row.price, row.status]), [[100, "WATCHLIST"]]);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("two authorized sources share only an explicitly identified listing", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-cross-source-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    for (const sourceId of ["source-a", "source-b"]) {
      const adapter = new AuthorizedFileAdapter(sourceId, "licensed export");
      const batch = adapter.fetchOrImport(JSON.stringify([{ ...base, sourceId,
        canonicalListingId: "shared-123" }]), "json");
      store.importSourceObservations(adapter, batch);
    }
    const repository = new MarketRepository(store);
    const item = repository.items(new URLSearchParams("q=魔靈石")).items[0];
    const listings = repository.listings(item.id, new URLSearchParams());
    assert.equal(listings.total, 1);
    assert.deepEqual(listings.items[0].sources.sort(), ["source-a", "source-b"]);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM source_observations").get().count, 2);
    assert.equal(repository.history(item.id, "30d").asks[0].samples, 1);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("same item name with different refine and card specifications remains separate", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-specs-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const adapter = new AuthorizedFileAdapter("user-file", "licensed export");
    const batch = adapter.fetchOrImport(JSON.stringify([base, { ...base,
      sourceListingId: "refined", itemRefining: 7, slot_1: "卡片 A" }]), "json");
    store.importSourceObservations(adapter, batch);
    const items = new MarketRepository(store).items(new URLSearchParams("q=魔靈石"));
    assert.equal(items.total, 2);
    assert.notEqual(items.items[0].id, items.items[1].id);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("failed import rolls back observations and emits no analysis event", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-rollback-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const adapter = new AuthorizedFileAdapter("user-file", "user-owned export");
    const batch = adapter.fetchOrImport(JSON.stringify([{ ...base,
      observedAt: new Date().toISOString() }]), "json");
    store.db.exec(`CREATE TRIGGER fail_event BEFORE INSERT ON observation_events
      BEGIN SELECT RAISE(ABORT, 'event failed'); END`);
    assert.throws(() => store.importSourceObservations(adapter, batch), /event failed/);
    for (const table of ["listings", "source_observations", "import_batches",
      "observation_events", "price_watchlist", "price_alerts"]) {
      assert.equal(store.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0);
    }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("post-commit analysis failure resumes from the stored event exactly once", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "roz-resume-import-"));
  const store = new MarketStore(path.join(directory, "market.sqlite"));
  try {
    const adapter = new AuthorizedFileAdapter("user-file", "user-owned export");
    const observedAt = new Date().toISOString();
    const batch = adapter.fetchOrImport(JSON.stringify([{ ...base, observedAt }]), "json");
    const spec = batch.valid[0].specification;
    store.saveObservations(store.startRun(), [1, 2, 3].map((number) => ({
      serverId: 529, keyword: "魔靈石", itemName: "魔靈石", shop: `seller-${number}`,
      price: 1000, quantity: 1, storeType: "販售", specification: spec,
      specComplete: true, ssi: `seller-${number}`
    })), [], { scannedKeywords: ["魔靈石"] });
    store.db.exec(`CREATE TRIGGER fail_watch BEFORE INSERT ON price_watchlist
      BEGIN SELECT RAISE(ABORT, 'analysis failed'); END`);
    assert.throws(() => store.importSourceObservations(adapter, batch), /analysis failed/);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM source_observations WHERE source_id='user-file'").get().count, 1);
    assert.equal(store.db.prepare("SELECT status FROM observation_events").get().status, "PENDING");
    assert.equal(store.db.prepare("SELECT event_type FROM observation_events").get().event_type,
      "ObservationCommitted");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM price_watchlist").get().count, 0);
    store.db.exec("DROP TRIGGER fail_watch");
    assert.equal(store.processPendingObservations(), 1);
    assert.equal(store.processPendingObservations(), 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM price_watchlist").get().count, 1);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM price_alerts").get().count, 0);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
