import {artwork} from '../services/news/articleArtwork.js';
import {permitsExcerpt,minimumPolicy,withdrawn,projectPublication} from '../services/news/publicationRights.js';
import {sourceDate,publicationDate} from '../services/news/articleIdentity.js';
import {editorialProjection} from '../services/news/publisherIdentity.js';
import {classificationProjection} from '../services/news/newsClassification.js';
// Salida para investigación. Nunca reenvía cuerpos de proveedores, prompts o rutas locales.
export function safeUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    for (const key of [...url.searchParams.keys()]) if (/token|key|secret|password|signature|auth/i.test(key)) url.searchParams.delete(key);
    url.hash = "";
    return url.href;
  } catch { return null; }
}
export function pick(value, keys) { return Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]])); }
export function publicStorageStatus(storage) {
  if (!storage) return null;
  const database = storage.worker?.database;
  return {
    ...pick(storage, ["state", "businessStorage", "storagePhase", "sqliteVersion", "completed", "failed", "rejected", "lastErrorCode"]),
    migrationVersions: (storage.migrations || []).map(row => row.version),
    queue: pick(storage.queue, ["pending", "inFlight", "cpuInFlight", "maxCpuInFlight", "bytes", "maxItems", "maxBytes"]),
    worker: { heartbeatAt: storage.worker?.heartbeatAt || null,
      sampledAt: database?.sampledAt || null,
      counts: pick(database?.counts, ["articles", "article_revisions", "events", "awareness_events", "source_polls", "acquisition_jobs"]),
      pipelines: (database?.pipelines || []).map(row => pick(row, ["pipelineId", "storageBackend", "startedAt", "completedAt", "status", "errorCode", "lastPersistedAt"])) }
  };
}
export function cleanText(value, max = 500) { return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, max) : null; }
export function permittedArticle(value, now = new Date().toISOString()) {
  if (withdrawn(value)) return projectPublication(value);
  const quality = value.provenance?.publishedAtQuality;
  const fallback = String(quality || "").startsWith("fallback-");
  const updateOnly = value.provenance?.publishedAtBasis === "updated";
  const policy = permitsExcerpt(value) ? value.usagePolicy || value.provenance.contentPolicy : minimumPolicy;
  const supplied = value.provenance?.sourceDate?.raw || value.publishedAt;
  const date = publicationDate(supplied,Date.parse(now));
  const headlineOnly = policy===minimumPolicy;
  const instant = date => sourceDate(date)?.instant ?? null;
  const synthetic = Boolean(value.synthetic || value.provenance?.synthetic || ["synthetic", "fallback"].includes(value.dataMode) || value.provider === "fallback");
  return {
    ...pick(value, ["id", "provider", "sourceId", "sourceName", "publisher", "topics", "sourceTopics", "itemCategories", "topicTags", "countryMentions", "synthetic", "dataMode"]),
    ...editorialProjection(value),
    ...(artwork(value)?{artwork:artwork(value)}:{}),
    ...(classificationProjection(value.classification) ? {classification:classificationProjection(value.classification)} : {}),
    ...(['critical','elevated','monitoring','low','unknown'].includes(value.threatLevel) ? {threatLevel:value.threatLevel} : {}),
    synthetic, dataMode: value.dataMode || (synthetic ? "synthetic" : "observed"),
    title: cleanText(value.title), excerpt: headlineOnly ? null : cleanText(value.excerpt || value.description), url: safeUrl(value.url || value.canonicalUrl),
    publishedAt: fallback || updateOnly || !value.publishedAt ? null : date.publishedAt,
    updatedAt: updateOnly && !fallback ? instant(value.updatedAt || value.publishedAt) : instant(value.updatedAt),
    receivedAt: instant(value.receivedAt || value.fetchedAt || (fallback ? value.publishedAt : null)) || now,
    usagePolicy: typeof policy === "string" ? cleanText(policy, 100) : pick(policy, ["contentPolicy", "mode", "allowFullText", "attributionRequired"]),
    provenance: {
      ...(value.provenance?.sourceUpdatedDate?.raw ? {sourceUpdatedDate:sourceDate(value.provenance.sourceUpdatedDate.raw)} : {}),
      ...(value.provenance?.sourceDate?.raw ? {sourceDate:sourceDate(value.provenance.sourceDate.raw)} : {}),
      ...(/^[a-f0-9]{64}$/.test(value.provenance?.guidHash) ? {guidHash:value.provenance.guidHash} : {}),
      ...pick(value.provenance, ["sourceId", "sourceType", "feedId", "queryProvider", "provider", "publisher", "fetchedAt", "publishedAtQuality", "publishedAtBasis", "stale", "synthetic", "methodVersion", "contentPolicy"]), ...(supplied && !fallback && !updateOnly && !date.publishedAt ? {publishedAtQuality:date.publishedAtQuality,sourceDate:sourceDate(supplied)} : {}),
      ...(value.provenance?.sourceUrl ? { sourceUrl: safeUrl(value.provenance.sourceUrl) } : {}) }
  };
}
const privateKey = /token|secret|password|api.?key|authorization|cookie|requestUrls?|responsePreview|fullText|\bcontent\b|rawBody|prompt|headers|diagnostic|endpoint|baseUrl|stateFile|snapshotPath|historyDir|persistenceError|lastError|lastUpstreamError|errorMessage|lastDiagnostic|lastPoll|logs|stack|command|providerErrors|recentCycleErrors|transportDiagnostics|^error$|^message$|^body$|^payload$|^rawArticles$|^attempts$/i;
export function publicProjection(value, depth = 0, textLimit = 2000, sourceEvaluation = false) {
  if (depth > 18) return null;
  if (Array.isArray(value)) return value.map(item => publicProjection(item, depth + 1, textLimit,sourceEvaluation));
  if (!value || typeof value !== "object") {
    if (typeof value !== "string") return value ?? null;
    if (/^https?:\/\//i.test(value)) return safeUrl(value);
    if (/^(?:\/(?!api(?:\/|$))|file:|Bearer\s)/i.test(value)) return null;
    return cleanText(value, textLimit);
  }
  if (withdrawn(value)) return projectPublication(value);
  const comparisonPublication=value.methodVersion==='coverage-claims-v1'&&value.articleId&&Array.isArray(value.claimIds);
  if(sourceEvaluation&&value.textScope&&Object.hasOwn(value,'originChainId')&&value.publishedAt&&value.url)return {...pick(value,['id','articleId','articleRevision','publishedAt','receivedAt','originChainId','textScope','type']),title:cleanText(value.title,600),url:safeUrl(value.url)};
  if (!comparisonPublication && !value.eventId && value.title && (value.publishedAt !== undefined || value.provider) && value.url) {
    return { ...permittedArticle(value), ...publicProjection(pick(value, ["originalIds", "archiveFirstSeenAt", "archiveLastSeenAt", "archiveChangedAt", "contentRevision", "revision", "provenances", "matchReasons", "materiality", "claimStatus"]), depth + 1) };
  }
  const result = Object.fromEntries(Object.entries(value).filter(([key]) => !privateKey.test(key)).map(([key, entry]) => [key, publicProjection(entry, depth + 1, textLimit,sourceEvaluation)]));
  return result;
}
export function projectOperation(operation, data) {
  if(operation.projection==='world'){
    const {items,...meta}=data;
    return {...publicProjection(meta),items:(items||[]).map(row=>{
      const {title,...other}=pick(row,['id','kind','title','url','source','date','revision','countries','language','topic','level','reason','modality','usagePolicy','publishedAt','updatedAt','receivedAt','detectedAt','observedAt','occurredAt','origin','batch','episode','publishedDate','artwork','eventCode','locationBasis']);
      return {...publicProjection(other),title:cleanText(title),url:safeUrl(row.url),excerpt:permitsExcerpt(row)?cleanText(row.excerpt):null};
    })};
  }
  if(operation.id?.startsWith('news.source-evaluation'))return publicProjection(data,0,2000,true);
  if (operation.projection === "health") return publicProjection({ ...pick(data, ["build", "effectiveSchemaVersion", "status", "timestamp", "uptimeSeconds", "lastRefreshAt", "refreshIntervalMs", "sourceMode", "dataQuality"]), storage: publicStorageStatus(data.storage) });
  if (operation.projection === "admin-counts") return { generatedAt: data.generatedAt || null, summary: numericProjection(data.summary || {}), pagination: numericProjection(data.pagination || {}), itemCount: data.items?.length ?? data.entries?.length ?? null, metrics: numericProjection(data) };
  return publicProjection(data);
}
export function numericProjection(value, depth = 0) {
  if (depth > 8) return null;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value))) return value;
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) return value.slice(0, 100).map(item => numericProjection(item, depth + 1)).filter(item => item !== undefined);
  return Object.fromEntries(Object.entries(value).filter(([key]) => !privateKey.test(key)).map(([key, item]) => [key, numericProjection(item, depth + 1)]).filter(([, item]) => item !== undefined));
}
