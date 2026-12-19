const { parentPort, workerData } = require("node:worker_threads");
const { MarketStore } = require("./store.cjs");
const { AuthorizedFileAdapter } = require("./source_import.cjs");

let store;
let adapter;
let batch;
try {
  const { filename, input, ratio } = workerData;
  adapter = new AuthorizedFileAdapter(input.sourceId, input.authorizationReference);
  adapter.validateConfiguration();
  store = new MarketStore(filename);
  batch = adapter.fetchOrImport(input.content, input.format);
  parentPort.postMessage({ ok: true,
    report: store.importSourceObservations(adapter, batch, ratio) });
} catch (error) {
  const committed = store && batch && store.db.prepare(`SELECT id FROM import_batches
    WHERE source_id=? AND file_hash=?`).get(adapter.sourceId, batch.fileHash);
  if (committed) {
    parentPort.postMessage({ ok: true, report: { batchId: committed.id,
      inserted: 0, watchlist: 0, analysisDeferred: true, error: error.message } });
  } else {
  if (store && adapter) {
    const category = error instanceof SyntaxError || error instanceof TypeError ||
      error instanceof RangeError ? "VALIDATION_FAILED" : "IMPORT_FAILED";
    try { store.recordImportFailure(adapter, category); } catch { /* Preserve original error. */ }
  }
  parentPort.postMessage({ ok: false, error: error.message });
  }
} finally { store?.close(); }
