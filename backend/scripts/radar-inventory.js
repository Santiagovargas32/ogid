// Static inventory. Never load the application, a provider, its credentials or a database.
import { readFileSync, readdirSync } from 'node:fs';
import { OGID_OPERATIONS } from '../contracts/ogidOperations.js';
import { projectLegacyGeneratedSearches, projectLegacyRssFeeds, summarizeNewsSourceCatalog } from '../services/news/newsSourceCatalog.js';
import { AWARENESS_SOURCES } from '../services/awareness/awarenessCatalog.js';
import { MAP_LAYER_DEFINITIONS } from '../services/map/mapLayerRegistry.js';
import { PUBLISHERS } from '../services/news/publisherIdentity.js';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const files = dir => readdirSync(new URL('../' + dir, import.meta.url)).sort();
const counts = (rows, key) => Object.fromEntries(Object.entries(Object.groupBy(rows, key)).map(([k,v]) => [k,v.length]));
const feeds = [...projectLegacyRssFeeds(), ...projectLegacyGeneratedSearches()];
const inventory = {
  ...summarizeNewsSourceCatalog(),
  rssRoles: counts(feeds.filter(f => !f.generated), f => f.role),
  generatedHosts: counts(feeds.filter(f => f.generated), f => new URL(f.url).hostname),
  publishers: PUBLISHERS.length,
  awareness: counts(AWARENESS_SOURCES, s => s.admissionState),
  map: counts(MAP_LAYER_DEFINITIONS, layer => layer.capability),
  seeded: MAP_LAYER_DEFINITIONS.filter(layer => layer.capability === 'seeded').map(layer => layer.id),
  operations: counts(OGID_OPERATIONS, op => op.profile)
};

const args = process.argv.slice(2);
const source = args.find(arg => arg !== '--detail');
if (source) {
  const section = readFileSync(source, 'utf8').replaceAll('\r', '').split('===== 3.')[0];
  const rows = section.split(/^ID: /m).slice(1).map(block => {
    const field = name => block.split('\n').find(line => line.startsWith(name + ': '))?.slice(name.length + 2);
    return [block.split('\n')[0], field('Nombre'), field('Tipo'), field('Estado catalogado'), field('Rol'), field('URL')];
  });
  const expected = feeds.map(f => [f.sourceId, f.label, f.type, f.disabled ? 'disabled' : 'enabled', f.role, f.url]);
  const actual = new Set(rows.map(row => JSON.stringify(row)));
  inventory.comparison = { rows: rows.length, unique: actual.size, mismatches: expected.filter(row => !actual.has(JSON.stringify(row))).length };
  if (actual.size !== rows.length || rows.length !== feeds.length || inventory.comparison.mismatches) process.exitCode = 1;
}
if (args.includes('--detail')) {
  inventory.migrations = files('storage/migrations').filter(f => f.endsWith('.sql')).map(file => {
    const sql = read('storage/migrations/' + file);
    return { file, tables: [...sql.matchAll(/\bCREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF NOT EXISTS\s+)?(\w+)/gi)].map(m => m[1]),
      indexes: [...sql.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF NOT EXISTS\s+)?(\w+)/gi)].map(m => m[1]) };
  });
  inventory.routes = files('routes').filter(f => f.endsWith('.js')).flatMap(file =>
    [...read('routes/' + file).matchAll(/router\.(get|put|post|patch|delete|use)\(\s*["']([^"']+)/g)]
      .map(([,method,path]) => ({file,method,path})));
  inventory.contracts = OGID_OPERATIONS.map(({id,method,path,tool,effects,cost,scope}) => ({id,method,path,tool,effects,cost,scope}));
  inventory.references = {};
  for (const file of ['server.js','services/refreshOrchestratorService.js','services/research/newsArchive.js',
    'storage/sqlNewsArchive.js','storage/businessRuntime.js','storage/storageWorker.js','contracts/storageOperations.js',
    '../frontend/js/dashboard.js','../frontend/js/api.js','../frontend/js/admin.js','../integrations/ogid-mcp/src/operations.js']) {
    inventory.references[file] = read(file).split('\n').flatMap((line,index) => {
      const match = line.match(/\b(?:from\s+["'][^"']+|(?:api|router|orchestrator)\.\w+|setInterval|setTimeout|[a-zA-Z]+\.start\(|\w+\.broadcast\()/g);
      return match ? [[index + 1, match]] : [];
    });
  }
}
console.log(JSON.stringify(inventory, null, 2));
