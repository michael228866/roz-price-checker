class SyncScheduler {
  constructor(maxQueued = 32) {
    if (!Number.isInteger(maxQueued) || maxQueued < 1) throw new RangeError("Invalid queue size");
    this.maxQueued = maxQueued;
    this.queue = [];
    this.sources = new Set();
    this.running = false;
  }

  run(sourceId, task) {
    if (typeof sourceId !== "string" || !sourceId || typeof task !== "function") {
      return Promise.reject(new TypeError("Invalid sync task"));
    }
    if (this.sources.has(sourceId)) return Promise.reject(new Error("SOURCE_ALREADY_SYNCING"));
    if (this.queue.length >= this.maxQueued) return Promise.reject(new Error("SYNC_QUEUE_FULL"));
    this.sources.add(sourceId);
    return new Promise((resolve, reject) => {
      this.queue.push({ sourceId, task, resolve, reject });
      this.drain();
    });
  }

  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        try { job.resolve(await job.task()); }
        catch (error) { job.reject(error); }
        finally { this.sources.delete(job.sourceId); }
      }
    } finally { this.running = false; }
  }

  status() { return { running: this.running, queued: this.queue.length,
    sources: [...this.sources] }; }
}

module.exports = { SyncScheduler };
