// Registro compartido: contratos de transporte, permisos e inventario API→MCP.
// Sin imports de runtime ni secretos. Los parámetros son valores tipados; nunca URLs/rutas libres.
export const OPERATIONS_VERSION = "3.0.0";
import {DOSSIER_PROPOSE,DOSSIER_REVIEW} from '../services/news/sourceDossierSchema.js';
import {SOURCE_IMPORT_PROPERTIES,SOURCE_IMPORT_REQUIRED} from '../services/news/sourceAssessmentSchema.js';
import {COMPARISON_REVIEW_PROPERTIES,COMPARISON_REVIEW_REQUIRED} from '../services/news/comparisonSchema.js';
import {SITUATION_REVIEW_PROPERTIES,SITUATION_REVIEW_REQUIRED} from '../services/situations/reviewSchema.js';
import {createHash} from "node:crypto";
export { storageOperationContract } from './storageOperations.js';
const str = (maxLength = 128) => ({ type: "string", minLength: 1, maxLength });
const int = (minimum, maximum) => ({ type: "integer", minimum, maximum });
const choice = (...values) => ({ type: "string", enum: values });
const array = (items = str(), maxItems = 50) => ({ type: "array", items, minItems: 1, maxItems, uniqueItems: true });
const date = { type: "string", format: "date-time" };
const country = { type: "string", pattern: "^[A-Z]{2}$" };
const countries = array(country);
const limit = int(1, 100);
const intel = { countries: array({ type: "string", pattern: "^(ALL|[A-Z]{2})$" }), sources: array(str(40)), limit: int(1,200), order: choice("critical", "recent"), q: str(200), page: int(1,10000), windowHours: int(1,720), includeOlder: { type: "boolean" } };
const awareness = { domain: array(choice("macro", "regulatory", "geopolitical", "security")), kinds: array(choice("macro_scheduled", "macro_release", "regulatory_filing", "official_security_release", "maritime_alert")), status: array(choice("scheduled", "live", "released", "updated", "cancelled")), countries, from: date, to: date, limit };
export const NEWS_SEARCH_PARAMS = { countries, q: str(200), topics: array(str(64), 20), sources: array(str(128), 30), providers: array(str(40), 20), from: date, to: date, timeField: choice("publishedAt", "updatedAt", "receivedAt", "archiveChangedAt"), limit, cursor: str(2048), maxBytes: int(4096, 524288) };
function schema(properties = {}, required = []) { return { type: "object", properties, required, additionalProperties: false }; }
function op(id, method, path, parameters = {}, options = {}) {
  return Object.freeze({ ...options, id, method, path, parameters: schema(parameters, options.required || []), body: options.body ? schema(options.body, options.bodyRequired || []) : null,
    profile: options.profile || "research", scope: options.scope || "read:stored", effects: options.effects || "stored/local-calculation", cost: options.cost || "no-provider", fixed: options.fixed || {},
    retention: options.retention || "current snapshot; consult response coverage", provenance: options.provenance || "OGID runtime; source metadata", quality: "preserve mode, dates, stale/synthetic and missing values",
    projection: options.projection || "public", tool: options.tool || (options.profile === "operator" ? "ogid_operator" : "ogid_query") });
}
const mutation = (scope) => ({ profile: "operator", scope, effects: "mutation", cost: "see runtime quotas" });
const dateOnly={type:'string',pattern:'^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$'};
const world={country,region:choice('LATAM','EU','ME','AFR','ASIA','NA','OC'),to:dateOnly,cursor:str(48),limit:int(1,60)};
const analytics={country,hours:choice('1','6','24','168','720'),cursor:str(48),limit:int(1,60)};
const ranking={...analytics,sort:choice('total','publishers','priority','delta','geopolitical','economic','combined'),baseline:choice('7','30')};
export const OGID_OPERATIONS = Object.freeze([
  op('intelligence.summary','GET','/api/world/summary',{...ranking,page:int(1,249),days:choice('90','365')},
    {effects:'Live page number or revision-bound cursor. Unique observed publications and closed UTC scores. Hourly comparison requires measured coverage. Defaults to 24 hours.'}),
  op('countries.activity','GET','/api/world/activity',ranking,{effects:'Rank by publication activity or supported score, null when insufficient.'}),
  op('countries.comparison','GET','/api/world/comparison',{country,year:{type:'string',pattern:'^[1-9][0-9]{3}$'},episode:choice('september-11','argentina','uruguay','financial','sovereign')},
    {required:['country'],effects:'Partial HDD samples by month and evidence type. Detection is not publication or occurrence.'}),
  op('signals.anomalies','GET','/api/world/anomalies',{country,baseline:ranking.baseline,cursor:str(48),limit},{effects:'Silent last closed hour against comparable previous hours.'}),
  op('signals.trends','GET','/api/world/trends',analytics,{effects:'Language-separated terms and publisher counts. Activity only.'}),
  op('alerts.classified','GET','/api/world/alerts',{...analytics,scope:choice('priority','all'),level:choice('critical','elevated','monitoring','low','unknown'),
    category:choice('security','humanitarian','diplomacy','banking','trade','economy','agenda','politics','other'),evidence:choice('attributed','reviewed')},
    {effects:'Priority RSS by default, all classifications on request. Only reported publications can be priority.'}),
  op('review.queue','GET','/api/admin/review-queue',{limit:int(1,20),cursor:str(48)},{profile:'operator',scope:'situations:write',effects:'Read pending situations and source revisions. No validation.'}),
  op('world.archive','GET','/api/world/archive',{...world,from:dateOnly,topic:choice('economy','geo','other','focus'),kind:choice('headline','candidate','article','official','press'),episode:choice('september-11','argentina','uruguay','financial','sovereign'),language:{type:'string',pattern:'^[a-z]{2,3}$'},source:str(100),q:str(100)},
    {projection:'world',retention:'Active metadata plus all compatible HDD segments across available years. UTC calendar dates by publication, reception fallback or GDELT detection. Candidate events unverified.'}),
  op('coverage.status','GET','/api/world/coverage',{from:dateOnly,to:dateOnly},{effects:'Discovered years, compatible databases, unavailable files, monthly coverage and active metadata count'}),
  op('countries.instability','GET','/api/world/instability',world,{effects:'Last complete UTC day, partial country ranking. Null is insufficient evidence, mentions do not score.'}),
  op('countries.history','GET','/api/world/history',world,{effects:'28 closed UTC days for country, default ES. Recalculated with current evidence.'}),
  op('countries.evidence','GET','/api/world/evidence',world,{effects:'Supported reviewed incidents and source revision references only'}),
  op('situations.list','GET','/api/situations',{profile:choice('all','geo','agenda','macro','regulation','crypto'),institution:str(160),body:str(128),topic:str(64),action:str(64),stage:str(64),geo:str(64),atSequence:int(0,Number.MAX_SAFE_INTEGER),knownAt:date,kind:choice('situation','incident'),timeField:choice('changed','occurred','published'),from:date,to:date,cursor:str(4096),limit,maxBytes:int(4096,262144)},{retention:'stable domain-sequence cut; candidate situations and explicitly reviewed incidents; event time may be unknown'}),
  op('situations.status','GET','/api/situations/status',{}, {retention:'durable source cursors, bootstrap and explicit backlog/error; no provider or model calls'}),
  op('situations.changes','GET','/api/situation-changes',{sinceSequence:int(0,Number.MAX_SAFE_INTEGER),cursor:str(4096),limit,maxBytes:int(4096,262144)},{retention:'durable idempotent outbox; historical changes explicit; reading does not ACK delivery'}),
  op('situations.detail','GET','/api/situations/:id',{atSequence:int(0,Number.MAX_SAFE_INTEGER),cursor:str(4096),limit,maxBytes:int(4096,262144)},{pathParameters:schema({id:str()},['id']),retention:'exact evidence at a frozen domain cut; corrections invalidate current use without rewriting history'}),
  op('situations.revisions','GET','/api/situations/:id/revisions',{cursor:str(4096),limit,maxBytes:int(4096,262144)},{pathParameters:schema({id:str()},['id']),retention:'immutable domain revisions; occurrence, publication, reception and knowledge changes are distinct'}),
  op('situations.review','POST','/api/admin/situations/review',{}, {...mutation('situations:write'),body:SITUATION_REVIEW_PROPERTIES,bodyRequired:SITUATION_REVIEW_REQUIRED,cost:'attributed idempotent incident creation/association/review; exact processed evidence required; no providers'}),
  op('news.comparisons','GET','/api/news/comparisons',{articleId:str(),from:date,to:date,cursor:str(4096),limit,maxBytes:int(4096,262144)},{retention:'append-only derived coverage; cursor freezes revisions and window; at most 31 days'}),
  op('news.comparison.changes','GET','/api/news/comparisons/changes',{sinceSequence:int(0,Number.MAX_SAFE_INTEGER),cursor:str(4096),limit,maxBytes:int(4096,262144)},{retention:'durable ordered revision log; no consumer ACK; follow every nextCursor'}),
  op('news.comparison','GET','/api/news/comparisons/:id',{cursor:str(4096),limit,maxBytes:int(4096,262144)},{pathParameters:schema({id:str()},['id']),retention:'frozen member page with attributed claims; relation hints only for returned publications'}),
  op('news.claim','GET','/api/news/claims/:id',{cursor:str(4096),limit,maxBytes:int(4096,262144)},{pathParameters:schema({id:str()},['id']),retention:'immutable publication revision and paginated reviewer links; currentness explicit'}),
  op('news.comparison.review','POST','/api/admin/news/comparisons/review',{}, {...mutation('news:comparisons:write'),body:COMPARISON_REVIEW_PROPERTIES,bodyRequired:COMPARISON_REVIEW_REQUIRED,cost:'audited idempotent merge/split/origin/claim-link; at most 500 publications per merge; no providers'}),
  op('news.source-assessments','GET','/api/news/source-assessments',{publisherIds:array(str(100),50),edition:str(100),politicalScope:str(80),view:choice('subjects','records'),asOf:date,knownAt:date,cursor:str(4096),limit,maxBytes:int(4096,262144)},{effects:'pure stored temporal source assessments; no providers',retention:'append-only revisions; asOf and knownAt distinguish validity and knowledge'}),
  op('news.source-assessment','GET','/api/news/source-assessments/:id',{revision:int(1,1000000),asOf:date,knownAt:date},{pathParameters:schema({id:str(100)},['id']),effects:'pure stored assessment detail; no providers'}),
  op('news.source-coverage','GET','/api/news/source-coverage',{from:date,to:date,knownAt:date,politicalScope:str(80),maxBytes:int(4096,262144)},{effects:'bounded normalized archive facets; no providers; pending backfill explicit'}),
  op('news.source-assessments.import','POST','/api/admin/news/source-assessments/import',{}, {...mutation('news:assessments:write'),body:SOURCE_IMPORT_PROPERTIES,bodyRequired:SOURCE_IMPORT_REQUIRED,cost:'max 25 assessments and 25 profiles / 64 KiB; dry-run default; redistribution permission required'}),
  op('news.source-evaluations','GET','/api/news/source-evaluations',{publisherId:str(100),edition:str(100),asOf:date,knownAt:date,cursor:str(4096),limit:int(1,30),maxBytes:int(4096,262144)},{effects:'stored human-approved evaluations only; political and journalism dimensions separate'}),
  op('news.source-evaluation','GET','/api/news/source-evaluations/:id',{revision:int(1,1000000),section:choice('overview','evidence','sample','observations'),asOf:date,knownAt:date,cursor:str(4096),limit:int(1,30),maxBytes:int(4096,262144)},{pathParameters:schema({id:str(100)},['id']),effects:'stored approved evidence and frozen sample pages; no providers'}),
  op('news.source-evaluations.pending','GET','/api/admin/news/source-evaluations',{publisherId:str(100),edition:str(100),asOf:date,knownAt:date,cursor:str(4096),limit:int(1,30),maxBytes:int(4096,262144)},{profile:'operator',scope:'news:assessments:write',effects:'stored proposals and review status; read only'}),
  op('news.source-evaluation.pending','GET','/api/admin/news/source-evaluations/:id',{revision:int(1,1000000),section:choice('overview','evidence','sample','observations'),asOf:date,knownAt:date,cursor:str(4096),limit:int(1,30),maxBytes:int(4096,262144)},{profile:'operator',scope:'news:assessments:write',pathParameters:schema({id:str(100)},['id']),effects:'stored draft pages; read only'}),
  op('news.source-evaluations.propose','POST','/api/admin/news/source-evaluations/propose',{}, {...mutation('news:assessments:write'),body:DOSSIER_PROPOSE,bodyRequired:Object.keys(DOSSIER_PROPOSE),cost:'one immutable dossier / 64 KiB; no model or provider calls'}),
  op('news.source-evaluations.review','POST','/api/admin/news/source-evaluations/review',{}, {...mutation('news:assessments:write'),body:DOSSIER_REVIEW,bodyRequired:Object.keys(DOSSIER_REVIEW),cost:'human review bound to exact revision and content hash; atomic publication'}),
  op("health", "GET", "/api/health", {}, { tool: "ogid_health", projection: "health" }),
  op("health.live", "GET", "/api/health/live", {}, { projection: "health" }),
  op("health.ready", "GET", "/api/health/ready", {}, { projection: "health" }),
  op("capabilities", "GET", "/api/capabilities", {}, { tool: "ogid_get_capabilities" }),
  ...["news"].map(name => op(`intel.${name}`, "GET", `/api/intel/${name}`, intel, { projection: name === "news" ? "news" : "public", ...(name === "news" ? { tool: "ogid_get_news" } : {}) })),
  op("awareness", "GET", "/api/intel/awareness-snapshot", awareness, { tool: "ogid_get_awareness", projection: "awareness", retention: "backend retention policy (365-day default); public admission only" }),
  op("news.aggregate", "GET", "/api/news/aggregate", { countries, topic: str(64), threat: choice("critical", "elevated", "monitoring", "low"), limit }, { fixed: { stored: true }, projection: "aggregate" }),
  op("news.search", "GET", "/api/news/search", NEWS_SEARCH_PARAMS, { tool: "ogid_search_news", retention: "30 days of permitted metadata, starting on activation", projection: "archive" }),
  op("news.item", "GET", "/api/news/items/:id", {}, { pathParameters: schema({ id: str(128) }, ["id"]), tool: "ogid_get_news_item", projection: "archive" }),
]);
export const OPERATIONS_HASH=createHash("sha256").update(JSON.stringify({version:OPERATIONS_VERSION,operations:OGID_OPERATIONS})).digest("hex");
export function getOperation(id) { return OGID_OPERATIONS.find(operation => operation.id === id) || null; }
export function validIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}
export function validateValue(value, definition) {
  if(Array.isArray(definition.type))return definition.type.some(type=>validateValue(value,{...definition,type}));
  if(definition.type==='null')return value===null;
  if (definition.enum && !definition.enum.includes(value)) return false;
  if (definition.type === "object") return value && !Array.isArray(value) && typeof value === "object"
    && (definition.required || []).every(key => value[key] !== undefined)
    && Object.entries(value).every(([key, entry]) => Object.hasOwn(definition.properties, key) && validateValue(entry, definition.properties[key]));
  if (definition.type === "array") return Array.isArray(value) && value.length >= (definition.minItems || 0) && value.length <= definition.maxItems
    && (!definition.uniqueItems || new Set(value.map(item => JSON.stringify(item))).size === value.length) && value.every(item => validateValue(item, definition.items));
  if (definition.type === "string") return typeof value === "string" && value.length >= (definition.minLength || 0) && value.length <= (definition.maxLength || 10000)
    && (!definition.pattern || new RegExp(definition.pattern).test(value)) && (definition.format !== "date-time" || validIsoDate(value));
  if (definition.type === "boolean") return typeof value === "boolean";
  return typeof value === "number" && Number.isFinite(value) && (definition.type !== "integer" || Number.isInteger(value)) && value >= (definition.minimum ?? -Infinity) && value <= (definition.maximum ?? Infinity);
}
export function parseOperationQuery(query, operation) {
  const values = {};
  for (const [key, raw] of Object.entries(query)) {
    if (!Object.hasOwn(operation.parameters.properties, key)) throw new Error("INVALID_ARGUMENTS");
    if (typeof raw !== "string") throw new Error("INVALID_ARGUMENTS");
    const def = operation.parameters.properties[key];
    values[key] = def.type === "array" ? raw.split(",").map(item => def.items.type === "integer" || def.items.type === "number" ? Number(item) : item.trim()) : def.type === "integer" || def.type === "number" ? Number(raw) : def.type === "boolean" ? raw === "true" ? true : raw === "false" ? false : null : raw;
  }
  if (!validateValue(values, operation.parameters)) throw new Error("INVALID_ARGUMENTS");
  if (values.from && values.to && Date.parse(values.from) > Date.parse(values.to)) throw new Error("INVALID_WINDOW");
  return values;
}
export function operationPath(operation, values = {}) {
  return operation.path.replace(/:([a-zA-Z]+)/g, (_match, name) => {
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(String(values[name] || ""))) throw new Error("INVALID_PATH_ARGUMENT");
    return encodeURIComponent(values[name]);
  });
}
