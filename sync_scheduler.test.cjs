const test = require("node:test");
const assert = require("node:assert/strict");
const { SyncScheduler } = require("./sync_scheduler.cjs");

test("sync scheduler serializes writers, rejects duplicate sources, and recovers after failure", async () => {
  const scheduler = new SyncScheduler(1);
  const order = [];
  let release;
  const first = scheduler.run("gnjoy-ui", async () => {
    order.push("scan-start");
    await new Promise((resolve) => { release = resolve; });
    order.push("scan-end");
  });
  const second = scheduler.run("user-file", () => { order.push("import"); throw new Error("disk error"); });
  await assert.rejects(scheduler.run("gnjoy-ui", () => {}), /SOURCE_ALREADY_SYNCING/);
  await assert.rejects(scheduler.run("third", () => {}), /SYNC_QUEUE_FULL/);
  assert.deepEqual(scheduler.status().sources, ["gnjoy-ui", "user-file"]);
  release();
  await first;
  await assert.rejects(second, /disk error/);
  await scheduler.run("user-file", () => { order.push("retry"); });
  assert.deepEqual(order, ["scan-start", "scan-end", "import", "retry"]);
  assert.equal(scheduler.status().queued, 0);
});
