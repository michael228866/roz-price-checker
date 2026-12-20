const test = require("node:test");
const assert = require("node:assert/strict");
const { buildSegments, summarize } = require("./challenge_report.cjs");

const at = (minutes) => new Date(Date.UTC(2026, 11, 1) + minutes * 60000).toISOString();

test("challenge report splits by settings, challenges and idle gaps", () => {
  const runs = [
    { id: 1, startedAt: at(0), pages: 40 }, { id: 2, startedAt: at(20), pages: 40 },
    { id: 3, startedAt: at(40), pages: 40 },                // challenged after 10 pages
    { id: 4, startedAt: at(200), pages: 30 },               // after cooldown
    { id: 5, startedAt: at(2000), pages: 30 }               // next day: idle gap
  ];
  const events = [
    { at: at(-1), code: "SCAN_SETTINGS", intervalMinutes: 20, maxPages: 5,
      queryDelaySeconds: 15 },
    { at: at(45), code: "CHALLENGE_REQUIRED", runId: 3, searches: 4, requests: 10 },
    { at: at(50), code: "CHALLENGE_REQUIRED", runId: 3, searches: 5, requests: 12 },
    { at: at(2000.2), code: "CHALLENGE_REQUIRED", runId: 5, searches: 1, requests: 0 }
  ];
  const segments = buildSegments(runs, events);
  assert.deepEqual(segments.map((s) => [s.reason, s.runs, s.pages, s.minutes]), [
    ["CHALLENGE", 3, 90, 45],          // 40 + 40 + 10 pages done before the challenge
    ["RECHALLENGE", 0, 2, 0],          // challenged again right after resuming
    ["IDLE_GAP", 1, 30, 20],           // active time ends one interval after the last run
    ["CHALLENGE_AT_START", 1, 0, 0]
  ]);
  assert.equal(segments[0].intervalMinutes, 20);
  assert.equal(segments[0].maxPages, 5);
  assert.deepEqual(summarize(segments), [{ setting: "20 分 / 5 頁 / 15 秒", segments: 2,
    challenges: 1, minutes: 65, pages: 120, minutesPerChallenge: 65, pagesPerChallenge: 120 }]);
});
