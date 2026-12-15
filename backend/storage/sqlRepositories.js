export function readMeta(db, key, fallback) {
  const row = db.prepare("SELECT value_json FROM runtime_meta WHERE key=?").get(key);
  return row ? JSON.parse(row.value_json) : fallback;
}
export function writeMeta(db, key, value) { db.prepare("INSERT INTO runtime_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json").run(key, JSON.stringify(value)); }
export function sourceRow(db, id, payload = {}) {
  db.prepare("INSERT INTO sources VALUES(?,?,?,?) ON CONFLICT(source_id) DO NOTHING").run(id, payload.publisher || payload.provider || id, payload.admissionState || "admitted", JSON.stringify(payload));
}
