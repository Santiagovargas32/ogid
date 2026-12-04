import { lstatSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { addDate, calendarId, CALENDAR_VERSION, tradingDay } from "../services/market/exchangeCalendar.js";

const MAX_INSTRUMENTS = 42;
const MAX_ROWS = 500;
const MAX_DAYS = 2000;
const MAX_DATE_SAMPLE = 10;
const DATASET = "provider-yahoo";
const INTERVAL = "1day";
const ADJUSTMENT = "splits";
const USAGE = "Usage: node scripts/audit-market-candle-coverage.js --archive FROZEN_COPY --instrument ID [--instrument ID ...] [--limit 1-500]";
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function parseArgs(args) {
  let archive, limit = MAX_ROWS, seenLimit = false;
  const ids = new Set();
  for (let i = 0; i < args.length; i += 2) {
    const [option, value] = args.slice(i, i + 2);
    if (!value || value.startsWith("--")) throw new Error(USAGE);
    if (option === "--archive" && !archive) archive = value;
    else if (option === "--instrument" && ID.test(value) && !ids.has(value)) ids.add(value);
    else if (option === "--limit" && !seenLimit && /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= MAX_ROWS) {
      seenLimit = true;
      limit = Number(value);
    } else throw new Error(USAGE);
  }
  if (!archive || !ids.size || ids.size > MAX_INSTRUMENTS) throw new Error(USAGE);
  return { archive, ids: [...ids], limit };
}

function frozenFile(path) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      lstatSync(path + suffix);
      throw new Error("SQLite sidecar found; use a sealed offline snapshot, not an active database.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error("Archive must be a regular, sealed offline SQLite snapshot.");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function inOrderOhlc({ open, high, low, close }) {
  return [open, high, low, close].every(value => Number.isFinite(value) && value > 0) &&
    low <= Math.min(open, close) && high >= Math.max(open, close);
}

function sessionDate(key, instrumentId) {
  const prefix = `${instrumentId}|${INTERVAL}|`;
  const value = typeof key === "string" && key.startsWith(prefix) ? key.slice(prefix.length) : "";
  if (!DAY.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : null;
}

function observe(instrument, rows, limit) {
  const { instrumentId, symbol, assetType, currency, timezone, exchange, alias, storedCalendarId } = instrument;
  const resolvedCalendarId = calendarId({
    mic: instrument.mic, calendarId: storedCalendarId, exchange
  });
  const calendarInstrument = { calendarId: resolvedCalendarId, exchange, timezone };
  let invalidOHLC = 0, missingVolume = 0, invalidVolume = 0, zeroVolume = 0, invalidSessionKeys = 0;
  let duplicatedSessions = 0, invalidTime = 0, aliasMismatches = 0;
  let partialCalendarSessions = 0, verifiedBoundaryMismatches = 0, unexpectedClosedSessions = 0;
  let verifiedMissingSessions = 0, unknownSessionsWithoutCandles = 0, spanTruncated = false;
  const dates = new Set(), missingDateSample = [], boundaryMismatchSample = [];
  for (const row of rows) {
    if (!inOrderOhlc(row)) invalidOHLC++;
    if (row.volume === null) missingVolume++;
    else if (!Number.isFinite(row.volume) || row.volume < 0) invalidVolume++;
    else if (row.volume === 0) zeroVolume++;
    if (alias && row.alias !== alias) aliasMismatches++;
    if (!Number.isFinite(Date.parse(row.openTime)) || !Number.isFinite(Date.parse(row.closeTime)) ||
        Date.parse(row.openTime) >= Date.parse(row.closeTime)) invalidTime++;
    const date = sessionDate(row.key, instrumentId);
    if (!date) {
      invalidSessionKeys++;
      continue;
    }
    if (dates.has(date)) duplicatedSessions++;
    dates.add(date);
    if (!resolvedCalendarId) continue;
    const day = tradingDay(calendarInstrument, date);
    if (day.partial) {
      partialCalendarSessions++;
      continue;
    }
    if (day.closed) unexpectedClosedSessions++;
    else if (day.openTime !== row.openTime || day.closeTime !== row.closeTime) {
      verifiedBoundaryMismatches++;
      if (boundaryMismatchSample.length < MAX_DATE_SAMPLE) boundaryMismatchSample.push(date);
    }
  }
  const ordered = [...dates].sort();
  if (resolvedCalendarId && ordered.length > 1) {
    const first = ordered[0], last = ordered.at(-1);
    let date = addDate(first, 1), scanned = 0;
    for (; date < last && scanned < MAX_DAYS; date = addDate(date, 1), scanned++) {
      if (dates.has(date)) continue;
      const day = tradingDay(calendarInstrument, date);
      if (day.closed) continue;
      if (day.partial) unknownSessionsWithoutCandles++;
      else {
        verifiedMissingSessions++;
        if (missingDateSample.length < MAX_DATE_SAMPLE) missingDateSample.push(date);
      }
    }
    spanTruncated = date < last;
  }
  return {
    instrumentId, symbol, assetType, currency, timezone, exchange, alias, storedCalendarId, resolvedCalendarId,
    status: rows.length ? "observed-archived" : "no-candles-in-this-archive",
    sample: {
      count: rows.length, limit, limitReached: rows.length === limit,
      firstOpen: rows.at(-1)?.openTime ?? null, lastClose: rows[0]?.closeTime ?? null,
      fetchedAtForLastClose: rows[0]?.fetchedAt ?? null
    },
    quality: { invalidOHLC, invalidTime, missingVolume, invalidVolume, zeroVolume, invalidSessionKeys, duplicatedSessions, aliasMismatches },
    calendar: {
      status: resolvedCalendarId ? dates.size ? "checked-with-ogid-rules" : "no-valid-session-keys" : "no-verified-venue-mapping",
      partialCalendarSessions: resolvedCalendarId ? partialCalendarSessions : null,
      verifiedBoundaryMismatches: resolvedCalendarId ? verifiedBoundaryMismatches : null,
      unexpectedClosedSessions: resolvedCalendarId ? unexpectedClosedSessions : null,
      verifiedMissingSessions: resolvedCalendarId && dates.size >= 2 ? verifiedMissingSessions : null,
      unknownSessionsWithoutCandles: resolvedCalendarId && dates.size >= 2 ? unknownSessionsWithoutCandles : null,
      spanTruncated, missingDateSample, boundaryMismatchSample
    }
  };
}

function audit({ archive, ids, limit }) {
  // No ambient config or default DB: operator must explicitly supply a sealed copy.
  if (!lstatSync(archive).isFile()) throw new Error("Archive must be a regular, non-symlink snapshot.");
  const path = realpathSync(archive);
  const before = frozenFile(path);
  const uri = pathToFileURL(path);
  uri.searchParams.set("immutable", "1");
  const db = new DatabaseSync(uri, { readOnly: true, allowExtension: false, timeout: 0 });
  let dataset, items;
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    dataset = db.prepare("SELECT source FROM market_datasets WHERE dataset_id=? AND adjustment_mode=?").get(DATASET, ADJUSTMENT);
    const instrument = db.prepare(`
      SELECT instrument_id AS instrumentId, symbol, asset_type AS assetType, currency, timezone,
             json_extract(metadata_json,'$.exchange') AS exchange, json_extract(metadata_json,'$.mic') AS mic,
             json_extract(metadata_json,'$.calendarId') AS storedCalendarId,
             json_extract(metadata_json,'$.providerSymbols.yahoo') AS alias
      FROM instruments WHERE instrument_id=?`);
    const candles = db.prepare(`
      SELECT session_key AS key, open_time AS openTime, close_time AS closeTime, fetched_at AS fetchedAt,
             open, high, low, close, volume, json_extract(provenance_json,'$.providerSymbol') AS alias
      FROM candles INDEXED BY candles_by_time
      WHERE instrument_id=? AND interval=? AND adjustment_mode=? AND dataset_id=?
      ORDER BY open_time DESC LIMIT ?`);
    items = ids.map(id => {
      const row = instrument.get(id);
      if (!row) return { instrumentId: id, status: "instrument-not-in-this-archive" };
      return observe(row, candles.all(id, INTERVAL, ADJUSTMENT, DATASET, limit), limit);
    });
  } finally {
    db.close();
  }
  if (before !== frozenFile(path)) throw new Error("Archive metadata changed during audit.");
  return {
    schemaVersion: 1, evidence: "historical-offline-only", calendarVersion: CALENDAR_VERSION,
    dataset: { id: DATASET, source: dataset?.source ?? null, interval: INTERVAL, adjustment: ADJUSTMENT },
    notVerified: ["current-freshness", "provider-cadence", "real-time", "weekly", "intraday", "extended-hours"],
    items
  };
}

export function runCandleCoverageAudit(args, { stdout, stderr }) {
  try {
    const output = args.length === 1 && args[0] === "--help"
      ? USAGE
      : JSON.stringify(audit(parseArgs(args)), null, 2);
    stdout.write(output + "\n");
    return 0;
  } catch (error) {
    stderr.write((error instanceof Error ? error.message : "Coverage audit failed.") + "\n");
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runCandleCoverageAudit(process.argv.slice(2), process);
}
