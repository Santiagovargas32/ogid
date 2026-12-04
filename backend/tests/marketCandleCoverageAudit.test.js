import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { runCandleCoverageAudit } from "../scripts/audit-market-candle-coverage.js";
import { CALENDAR_VERSION, tradingDay } from "../services/market/exchangeCalendar.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ogid-candle-coverage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, "sealed # daily.sqlite");
  const db = new DatabaseSync(archive);
  db.exec(`
    CREATE TABLE market_datasets(dataset_id TEXT PRIMARY KEY, source TEXT, adjustment_mode TEXT);
    CREATE TABLE instruments(instrument_id TEXT PRIMARY KEY, symbol TEXT, asset_type TEXT,
      currency TEXT, timezone TEXT, metadata_json TEXT);
    CREATE TABLE candles(instrument_id TEXT, interval TEXT, adjustment_mode TEXT, dataset_id TEXT,
       session_key TEXT, open_time TEXT, close_time TEXT, open REAL, high REAL, low REAL, close REAL,
       volume REAL, fetched_at TEXT, provenance_json TEXT);
    CREATE INDEX candles_by_time ON candles(instrument_id,interval,adjustment_mode,dataset_id,open_time DESC);
    INSERT INTO market_datasets VALUES ('provider-yahoo','provider-observed','splits');
  `);
  const instrument = db.prepare("INSERT INTO instruments VALUES (?,?,?,?,?,?)");
  instrument.run("example-equity", "EXAMPLE", "equity", "USD", "America/New_York",
    JSON.stringify({ exchange: "NasdaqGS", providerSymbols: { yahoo: "EXAMPLE" }, internalNote: "private-from-fixture" }));
  instrument.run("example-etf", "EXAMPLE.DE", "etf", "EUR", "Europe/Berlin",
    JSON.stringify({ exchange: "XETRA", providerSymbols: { yahoo: "EXAMPLE.DE" } }));
  instrument.run("example-empty", "EMPTY", "equity", "EUR", "UTC", "{}");
  const candle = db.prepare("INSERT INTO candles VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  function add(id, day, {
    source = "provider-yahoo", interval = "1day", open = 10, high = 20, low = 9, close = 15, vol = 100,
    openAt = "14:30", closeAt = "21:00", alias = "EXAMPLE"
  } = {}) {
    candle.run(id, interval, "splits", source, `${id}|${interval}|${day}`,
      `${day}T${openAt}:00.000Z`, `${day}T${closeAt}:00.000Z`, open, high, low, close,
      vol, `${day}T23:00:00.000Z`, JSON.stringify({ providerSymbol: alias }));
  }
  add("example-equity", "2026-03-02", { vol: null });
  add("example-equity", "2026-03-04", { high: 12, vol: 0, closeAt: "20:00", alias: "WRONG" });
  add("example-equity", "2026-03-05", { interval: "5min" });
  add("example-equity", "2026-03-06", { source: "provider-example-other" });
  add("example-etf", "2024-12-30", { openAt: "08:00", closeAt: "16:30", alias: "EXAMPLE.DE" });
  add("example-etf", "2025-12-30", { openAt: "08:00", closeAt: "16:30", alias: "EXAMPLE.DE" });
  add("example-etf", "2027-12-30", { openAt: "08:00", closeAt: "16:30", alias: "EXAMPLE.DE" });
  db.close();
  return { dir, archive };
}

function run(archive, ...args) {
  let stdout = "", stderr = "";
  const status = runCandleCoverageAudit(["--archive", archive, ...args], {
    stdout: { write: output => { stdout += output; } },
    stderr: { write: output => { stderr += output; } }
  });
  return { status, stdout, stderr };
}

test("CLI bounds a daily archive read and reports verifiable observations without writes", t => {
  const { dir, archive } = fixture(t);
  const before = readFileSync(archive);
  const result = run(archive, "--instrument", "example-equity");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.evidence, "historical-offline-only");
  assert.ok(output.notVerified.includes("current-freshness") && output.notVerified.includes("weekly"));
  assert.deepEqual(output.dataset, { id: "provider-yahoo", source: "provider-observed", interval: "1day", adjustment: "splits" });
  const [observed] = output.items;
  assert.equal(observed.resolvedCalendarId, "XNAS");
  assert.equal(observed.sample.count, 2);
  assert.equal(observed.sample.lastClose, "2026-03-04T20:00:00.000Z");
  assert.equal(observed.quality.missingVolume, 1);
  assert.equal(observed.quality.zeroVolume, 1);
  assert.equal(observed.quality.invalidOHLC, 1);
  assert.equal(observed.quality.aliasMismatches, 1);
  assert.deepEqual(observed.calendar.missingDateSample, ["2026-03-03"]);
  assert.deepEqual(observed.calendar.boundaryMismatchSample, ["2026-03-04"]);
  assert.ok(!result.stdout.includes(dir) && !result.stdout.includes("private-from-fixture"));
  assert.deepEqual(readFileSync(archive), before);
  assert.deepEqual(readdirSync(dir), ["sealed # daily.sqlite"]);
});

test("CLI does not upgrade partial calendars, empty series or absent identities into coverage", t => {
  const { archive } = fixture(t);
  const result = run(archive, "--instrument", "example-etf", "--instrument", "example-empty",
    "--instrument", "example-unknown", "--limit", "1");
  assert.equal(result.status, 0, result.stderr);
  const [etf, empty, absent] = JSON.parse(result.stdout).items;
  assert.equal(etf.resolvedCalendarId, "XETR");
  assert.equal(etf.calendar.partialCalendarSessions, 1);
  assert.equal(etf.calendar.verifiedBoundaryMismatches, 0);
  assert.equal(etf.calendar.verifiedMissingSessions, null);
  assert.equal(etf.sample.limitReached, true);
  assert.equal(empty.status, "no-candles-in-this-archive");
  assert.equal(empty.calendar.status, "no-verified-venue-mapping");
  assert.equal(empty.calendar.partialCalendarSessions, null);
  assert.deepEqual(absent, { instrumentId: "example-unknown", status: "instrument-not-in-this-archive" });
});

test("Xetra calendar uses the verified closing auction call only for the two year-end exceptions", () => {
  for (const [year, officialNotice] of [[2024, "Jahresschlussb%C3%B6rse%202024.pdf"], [2025, "Final%20trading%20session%202025n.pdf"]]) {
    const date = `${year}-12-30`;
    const session = tradingDay({ mic: "XETR" }, date);
    assert.equal(session.methodVersion, CALENDAR_VERSION);
    assert.equal(session.closed, false);
    assert.equal(session.earlyClose, true);
    assert.equal(session.halfDayPending, false);
    assert.equal(session.partial, false);
    assert.equal(session.openTime, `${date}T08:00:00.000Z`);
    assert.equal(session.closeTime, `${date}T13:00:00.000Z`);
    assert.ok(session.sources.some(source => source.endsWith(officialNotice)));
  }
  for (const [date, openUtc, closeUtc] of [["2025-10-24", "07:00", "15:30"], ["2026-03-06", "08:00", "16:30"]]) {
    const ordinary = tradingDay({ mic: "XETR" }, date);
    assert.equal(ordinary.closed, false);
    assert.equal(ordinary.partial, false);
    assert.equal(ordinary.earlyClose, false);
    assert.equal(ordinary.openTime, `${date}T${openUtc}:00.000Z`);
    assert.equal(ordinary.closeTime, `${date}T${closeUtc}:00.000Z`);
  }
});

test("CLI flags both incompatible historical closes without rewriting fixture rows", t => {
  const { dir, archive } = fixture(t);
  const before = readFileSync(archive);
  const result = run(archive, "--instrument", "example-etf");
  assert.equal(result.status, 0, result.stderr);
  const [observed] = JSON.parse(result.stdout).items;
  assert.equal(observed.calendar.partialCalendarSessions, 1);
  assert.equal(observed.calendar.verifiedBoundaryMismatches, 2);
  assert.deepEqual(observed.calendar.boundaryMismatchSample, ["2025-12-30", "2024-12-30"]);
  assert.deepEqual(readFileSync(archive), before);
  assert.deepEqual(readdirSync(dir), ["sealed # daily.sqlite"]);
});

test("CLI refuses sidecars, symlinks, duplicate IDs and invalid bounds", t => {
  const { archive, dir } = fixture(t);
  for (const bad of [[], ["--instrument", "example-equity", "--limit", "501"],
    ["--instrument", "example-equity", "--instrument", "example-equity"]]) {
    const result = run(archive, ...bad);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
    assert.equal(result.stdout, "");
  }
  const link = join(dir, "link.sqlite");
  symlinkSync(archive, link);
  const symlink = run(link, "--instrument", "example-equity");
  assert.equal(symlink.status, 1);
  assert.match(symlink.stderr, /non-symlink/);
  writeFileSync(archive + "-wal", "offline fixture guard");
  const sidecar = run(archive, "--instrument", "example-equity");
  assert.equal(sidecar.status, 1);
  assert.match(sidecar.stderr, /SQLite sidecar found/);
  assert.equal(readFileSync(archive + "-wal", "utf8"), "offline fixture guard");
});
