// Read-only report: how long and how many pages the scanner runs before GNJOY asks for a challenge.
// Usage: node challenge_report.cjs [userDataFolder]
const fs = require("node:fs");
const path = require("node:path");

const MINUTE = 60000;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
}

// runs: [{ id, startedAt, pages }] sorted by time. events: parsed market.log lines.
function buildSegments(runs, events) {
  const boundaries = events
    .filter((event) => ["SCAN_SETTINGS", "CHALLENGE_REQUIRED"].includes(event.code))
    .map((event) => ({ ...event, time: Date.parse(event.at) }))
    .sort((a, b) => a.time - b.time);
  const segments = [];
  let settings = null;
  let current = null;
  const requestsSoFar = new Map();
  const close = (reason, challenge = null) => {
    if (challenge && current) {
      // The challenged run resumes later: count only the pages it did before this challenge.
      const done = Math.max(0, (challenge.requests ?? 0) - (requestsSoFar.get(challenge.runId) ?? 0));
      requestsSoFar.set(challenge.runId, challenge.requests ?? 0);
      const last = current.runs.at(-1);
      if (last?.id === challenge.runId) current.runs[current.runs.length - 1] = { ...last, pages: done };
      else current.extraPages = done;
    }
    if (current && (current.runs.length || challenge)) {
      segments.push({ ...current, end: challenge?.time, reason, challenge });
    }
    current = null;
  };
  const open = (time) => { current = { start: time, settings, runs: [] }; };
  let index = 0;
  for (const run of [...runs, null]) {
    const time = run ? Date.parse(run.startedAt) : Infinity;
    while (index < boundaries.length && boundaries[index].time <= time) {
      const event = boundaries[index++];
      if (event.code === "SCAN_SETTINGS") {
        close("SETTINGS_CHANGED");
        settings = event;
      } else {
        if (!current) open(event.time);
        // A challenge on the very first search reflects the previous session, not this rate.
        const immediate = (event.searches ?? 0) <= 1 && (event.requests ?? 0) === 0;
        close(immediate ?"CHALLENGE_AT_START" : "CHALLENGE", event);
      }
    }
    if (!run) break;
    const last = current?.runs.at(-1);
    const gapLimit = Math.max(60, 2.5 * (settings?.intervalMinutes ?? 10)) * MINUTE;
    if (last && time - Date.parse(last.startedAt) > gapLimit) {
      close("IDLE_GAP");
    }
    if (!current) open(time);
    current.runs.push(run);
  }
  close("STILL_RUNNING");
  return segments.map((segment) => {
    const starts = segment.runs.map((run) => Date.parse(run.startedAt));
    const gaps = starts.slice(1).map((value, i) => (value - starts[i]) / MINUTE);
    const observed = median(gaps);
    const intervalMinutes = segment.settings?.intervalMinutes ??
      (observed === null ? null : Math.round(observed));
    // Without a challenge, count active time only: up to one interval after the last run.
    const end = segment.challenge ? segment.end : starts.at(-1) + (intervalMinutes ?? 0) * MINUTE;
    const minutes = Math.max(0, (end - segment.start) / MINUTE);
    const pages = segment.runs.reduce((sum, run) => sum + (run.pages ?? 0), segment.extraPages ?? 0);
    return {
      start: new Date(segment.start).toISOString(),
      // Challenged again before any new run: the time includes the user's handling, so it is not a rate.
      reason: segment.reason === "CHALLENGE" && !segment.runs.length ? "RECHALLENGE" : segment.reason,
      intervalMinutes,
      intervalSource: segment.settings ? "SETTINGS" : "OBSERVED",
      maxPages: segment.settings?.maxPages ?? null,
      queryDelaySeconds: segment.settings?.queryDelaySeconds ?? null,
      minutes: Math.round(minutes), runs: segment.runs.length, pages,
      pagesPerHour: minutes ? Math.round(pages / minutes * 60) : null,
      challengeSearches: segment.challenge?.searches ?? null,
      challengeRequests: segment.challenge?.requests ?? null
    };
  });
}

// Groups by setting: how many minutes and pages pass, on average, per challenge.
function summarize(segments) {
  const groups = new Map();
  for (const segment of segments) {
    if (["CHALLENGE_AT_START", "RECHALLENGE"].includes(segment.reason)) continue;
    const key = `${segment.intervalMinutes ?? "?"} 分 / ${segment.maxPages ?? "?"} 頁 / ${
      segment.queryDelaySeconds ?? "?"} 秒`;
    const group = groups.get(key) ?? { setting: key, segments: 0, challenges: 0, minutes: 0, pages: 0 };
    group.segments += 1;
    group.challenges += segment.reason === "CHALLENGE" ? 1 : 0;
    group.minutes += segment.minutes;
    group.pages += segment.pages;
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({ ...group,
    minutesPerChallenge: group.challenges ? Math.round(group.minutes / group.challenges) : null,
    pagesPerChallenge: group.challenges ? Math.round(group.pages / group.challenges) : null }));
}

function loadData(folder) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(folder, "market.sqlite"), { readOnly: true });
  try {
    const runs = db.prepare(`SELECT r.id, r.started_at AS startedAt,
      (SELECT COALESCE(SUM(page_count), 0) FROM scan_keyword_pages p WHERE p.run_id=r.id) AS pages
      FROM scan_runs r ORDER BY r.started_at, r.id`).all();
    const events = fs.readFileSync(path.join(folder, "market.log"), "utf8").split(/\r?\n/)
      .flatMap((line) => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } });
    return { runs, events };
  } finally { db.close(); }
}

if (require.main === module) {
  const folder = process.argv[2] ??
    path.join(process.env.APPDATA ?? "", "roz-shop-price-alert");
  const { runs, events } = loadData(folder);
  const segments = buildSegments(runs, events);
  const local = (iso) => new Date(iso).toLocaleString("zh-TW", { hour12: false });
  const reasons = { CHALLENGE: "被擋", CHALLENGE_AT_START: "開場即擋（不計）",
    RECHALLENGE: "繼續後又被擋（不計）",
    IDLE_GAP: "停止／關閉", SETTINGS_CHANGED: "改設定", STILL_RUNNING: "進行中" };
  console.log("各段紀錄（頁數只算已完成的關鍵字，被擋當下那個關鍵字不計）");
  console.table(segments.map((s) => ({ 開始: local(s.start), 結束原因: reasons[s.reason],
    間隔分: `${s.intervalMinutes ?? "?"}${s.intervalSource === "OBSERVED" ? "(推估)" : ""}`,
    頁數上限: s.maxPages ?? "?", 查詢間隔秒: s.queryDelaySeconds ?? "?", 持續分: s.minutes, 輪數: s.runs, 頁數: s.pages,
    每小時頁數: s.pagesPerHour ?? "-" })));
  console.log("依設定彙總（被擋次數少於 3 次的結論不可靠）");
  console.table(summarize(segments).map((g) => ({ 設定: g.setting, 段數: g.segments,
    被擋次數: g.challenges, 總分鐘: g.minutes, 總頁數: g.pages,
    平均幾分鐘被擋一次: g.minutesPerChallenge ?? "未被擋",
    平均幾頁被擋一次: g.pagesPerChallenge ?? "未被擋" })));
}

module.exports = { buildSegments, summarize };
