import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const frontendDir = path.resolve(backendDir, "../frontend");

async function frontendFile(relativePath) {
  return readFile(path.join(frontendDir, relativePath), "utf8");
}

test("dashboard and admin share valid branding and primary navigation", async () => {
  const [dashboard, admin, brandMark] = await Promise.all([
    frontendFile("index.html"),
    frontendFile("admin.html"),
    frontendFile("assets/ogid-logo.svg")
  ]);

  for (const html of [dashboard, admin]) {
    assert.match(html, /class="ogid-brand"/);
    assert.match(html, /<img src="\/assets\/ogid-logo\.svg" alt="OGID" class="ogid-brand-mark" \/>/);
    assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\/assets\/ogid-logo\.svg" \/>/);
    assert.match(html, /href="\/admin"/);
    assert.match(html, /href="\/"/);
    assert.doesNotMatch(html, /<img[^>]*>\s*<img/i);
  }

  assert.match(brandMark, /^<svg\b/);
  assert.match(brandMark, /viewBox="0 0 512 512"/);
  assert.match(brandMark, /href="data:image\/png;base64,/);
});

test("the classic map and feed share the original row, navigation and brief drawer",async()=>{
  const [html,script,map,css]=await Promise.all(['index.html','js/dashboard.js','js/map.js','css/styles.css'].map(frontendFile));
  for (const id of ['panel-hotspots','hotspot-map','panel-news','news-feed','country-filter-bar','news-detail-drawer','refresh-news-btn','panel-awareness','awareness-rss-list','awareness-official-list','awareness-mark-all-read']) {
    assert.ok(html.includes('id="'+id+'"'),id);
  }
  assert.doesNotMatch(html+script,/panel-advanced-intel|panel-situational|panel-risk|chart\.umd|intelligence\//);
  assert.ok(html.indexOf('panel-hotspots')<html.indexOf('panel-news'));
  assert.ok(css.includes('@media (min-width: 1200px)'));
  assert.ok(css.includes('grid-template-columns: minmax(0, 3fr) minmax(0, 2fr)'));
  assert.ok(map.includes('L.map(')&&map.includes('L.geoJSON(')&&map.includes('invalidateSize'));
  assert.ok(map.includes('exercise-point')&&map.includes('place.evidence'));
  assert.ok(script.includes('Offcanvas')&&script.includes('history.back()'));
  assert.ok(script.includes('escapeHtml(title)')&&script.includes('escapeHtml(paragraph)'));
  assert.doesNotMatch(html,/https?:|onclick=|onerror=|<iframe/);
  assert.doesNotMatch(map,/tileLayer|setInterval/);
});

test("admin keeps limits near pipeline without redundant fallback diagnostics", async () => {
  const [admin, adminScript] = await Promise.all([
    frontendFile("admin.html"),
    frontendFile("js/admin.js")
  ]);
  assert.ok(admin.indexOf("API Limits Monitor") > admin.indexOf("Pipeline Status"));
  assert.ok(admin.indexOf("API Limits Monitor") < admin.indexOf('id="intel-news-body"'));
  assert.doesNotMatch(admin, /Fallback Market Provider|market-fallback-diagnostics-body/);
  assert.doesNotMatch(adminScript, /No response preview available/);
});

test("only editorial controls are loaded by either classic page",async()=>{
  const [html,admin,js,ops,api]=await Promise.all(['index.html','admin.html','js/dashboard.js','js/admin.js','js/api.js'].map(frontendFile));
  assert.doesNotMatch([html,admin,js,ops,api].join(' '),/ai-enrichments|ai-country|panel-market|market.conditions|market.analytics|agent-process|chat-panel|renderAi|llama|opencode|price-chart|ticker|prediction|yahoo/i);
  assert.match(admin,/rss-feed-status-body/);
  assert.match(admin,/News Provider Flow/);
  assert.match(admin,/Server Summary/);
  assert.doesNotMatch(admin,/https?:|onclick=|onerror=|<iframe/);
});

test("Admin removes daily history and replay controls while keeping diagnostics", async () => {
 const [html,js]=await Promise.all([frontendFile("admin.html"),frontendFile("js/admin.js")]);
 assert.doesNotMatch(html,/history-title|history-form|history-import-form|events-replay|Consultar 500/);
 assert.doesNotMatch(js,/initAdminHistory|setInterval/);
 assert.match(js,/api.getHealth/);
 assert.match(js,/storage:sample:v1/);
 assert.match(js,/resourceCards/);
});
