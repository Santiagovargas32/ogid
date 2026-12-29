import {artwork} from '../news/articleArtwork.js';
import {editorialArticle,editorialContext,isGeneratedDraft} from '../news/editorialData.js';
import { AtomicJsonWriter } from "../shared/atomicJsonWriter.js";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AppError } from "../../utils/error.js";
import { permittedArticle, safeUrl } from "../../utils/researchProjection.js";

import { normalizeNewsFilters } from "../../utils/stableHash.js";
import {resolveEditorialIdentity} from '../news/publisherIdentity.js';
import {permitsExcerpt,minimumPolicy,projectPublication,tightened,withdrawn} from '../news/publicationRights.js';
import {articleIdentity,guidWitness,canonicalizeArticleUrl,publisherScope,suppliedTime} from '../news/articleIdentity.js';
import {classificationProjection} from '../news/newsClassification.js';
import {classifyRssArticle} from '../news/rssClassifier.js';
const DAY = 86400000;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const temporal = value => value && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
function legacyCanonicalUrl(value) {
  const safe = safeUrl(value);
  if (!safe) return null;
  const url = new URL(safe);
  for (const key of [...url.searchParams.keys()]) if (/^utm_|^(fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
  return url.href;
}
const archiveId=(key,time=null)=>'article-'+hash([key,time]).slice(0,32);

// Old archive keys omitted the editor. Look up at most the two former keys
// (accepted time or null) and reuse only a compatible, attributed row.
// Never assign a second publisher to an existing title/date collision.
function publicationKey(archive,article,legacyUrl,identity){
  const {records}=archive;
  const key=archiveId(article.url||identity);
  if(records.has?.(key))return key;
  const witness=guidWitness(article);
  if(witness) {
    // At most two alias targets. A second URL on the same GUID is a
    // conflict, never permission to reassign the first publication.
    const targets=archive.witnessTargets(witness,suppliedTime(article));
    if(targets.length===1) {
      const prior=records.get(targets[0]);
      if(prior && guidWitness(prior)===witness &&
        (!prior.url || !article.url || canonicalizeArticleUrl(prior.url)===article.url))return prior.id;
    }
  }
  // A legacy URL can use different query ordering. Use only a unique alias
  // with matching canonical evidence, never an arbitrary provider ID.
  const aliases=archive.indexedAliases?archive.aliasTargets(identity):[];
  if(aliases.length===1){
    const previous=records.get(aliases[0]);
    if(previous&&(article.url?canonicalizeArticleUrl(previous.url)===article.url:previous.publicationKey===identity))return previous.id;
  }
  if(article.url){
    const legacy=legacyUrl&&legacyUrl!==article.url&&records.get(archiveId(legacyUrl));
    return legacy?.id||key;
  }
  const title=article.title.toLowerCase(),time=suppliedTime(article);
  for(const stamp of new Set([time,null])){
    const old=records.get(archiveId(title,stamp));
    if(!old||old.url||(old.publicationKey&&old.publicationKey!==identity))continue;
    if(hash(publisherScope(old))!==hash(publisherScope(article)))continue;
    if(!stamp&&time&&old.provenance?.publishedAtQuality!=='future'&&old.publicationKey!==identity)continue;
    if(!stamp&&time&&!old.publicationKey&&old.sourceId!==article.sourceId)continue;
    return old.id;
  }
  return key;
}
function allowedArticle(value) {
  const admission = value.admissionState || value.source?.admissionState || value.provenance?.admissionState;
  return !isGeneratedDraft(value) && !["shadow", "blocked", "probing"].includes(admission) && value.shadow !== true && value.provenance?.shadow !== true;
}
function wireSize(data) {
  const payload = { ok: true, queriedAt: new Date().toISOString(), origin: "OGID", data, warnings: data.warnings, truncated: false };
  return Buffer.byteLength(JSON.stringify({ structuredContent: payload, content: [{ type: "text", text: JSON.stringify(payload) }] }));
}
export function projectNewsContext(snapshot, observedAt) {
  return {
    bucket: observedAt.slice(0, 13), observedAt,
    dataAsOf: snapshot.meta?.lastRefreshAt || null,
    quality: editorialContext({quality:snapshot.meta?.dataQuality || {}}).quality,
    risks: Object.fromEntries(Object.entries(snapshot.countries || {}).map(([iso, country]) => [
      iso, {score: country.score ?? null, level: country.level || null, updatedAt: country.updatedAt || null}
    ])),
  };
}

export class NewsArchive {
  constructor({ persistencePath = null, retentionDays = 30, maxItems = 100000, maxBytes = 67108864, now = Date.now, cursorTtlMs = 900000, maxSnapshots = 32, maxSnapshotItems = 200000 } = {}) {
    this.path = persistencePath; this.retentionDays = Math.max(30, retentionDays); this.maxItems = maxItems; this.maxBytes = maxBytes; this.now = now;
    this.cursorTtlMs = cursorTtlMs; this.maxSnapshots = maxSnapshots; this.maxSnapshotItems = maxSnapshotItems; this.snapshots = new Map(); this.cursorKey = randomBytes(32);
    this.rightsEpoch=0; this.records = new Map(); this.history = new Map(); this.revision = 0; this.startedAt = new Date(now()).toISOString(); this.lastIngestAt = null;
    this.recoveryStatus = "new"; this.capacityPrunedAt = null;
    this.hydrate(); this.prune();
    this.writer = new AtomicJsonWriter(this.path, () => { this.prune(); return { schemaVersion: "news-archive-v1", revision: this.revision, startedAt: this.startedAt, lastIngestAt: this.lastIngestAt, capacityPrunedAt: this.capacityPrunedAt, articles: [...this.records.values()], history: [...this.history.values()] }; });
  }
  hydrate() {
    if (!this.path) return;
    try {
      const data = JSON.parse(readFileSync(this.path, "utf8"));
      if (data.schemaVersion !== "news-archive-v1" || !Array.isArray(data.articles)) throw new Error("invalid-archive-schema");
      this.records = new Map(data.articles.map(article => [article.id, editorialArticle(article)]));
      this.history = new Map((data.history || []).map(row => [row.bucket, editorialContext(row)]));
      this.revision = data.revision || 0; this.startedAt = data.startedAt; this.lastIngestAt = data.lastIngestAt || null; this.capacityPrunedAt = data.capacityPrunedAt || null;
      this.recoveryStatus = "restored";
    } catch (error) {
      if (error.code === "ENOENT") return;
      // Nunca sobrescribir un archivo corrupto con uno vacío.
      throw new AppError("El archivo de noticias no puede recuperarse; conservarlo y revisar el respaldo.", 503, "ARCHIVE_RECOVERY_FAILED");
    }
  }
  persist() { this.writer.mark(); }
  async flush() { await this.writer.flush(); }
  prune() {
    const cutoff = this.now() - this.retentionDays * DAY;
    const retained = [...this.records.values()].filter(article => temporal(article.archiveLastSeenAt) >= cutoff).sort((a, b) => temporal(b.archiveLastSeenAt) - temporal(a.archiveLastSeenAt));
    let bytes = 0; const bounded = [];
    for (const article of retained) {
      const size = Buffer.byteLength(JSON.stringify(article));
      if (bounded.length >= this.maxItems || bytes + size > this.maxBytes) { this.capacityPrunedAt = new Date(this.now()).toISOString(); continue; }
      bytes += size; bounded.push(article);
    }
    this.records = new Map(bounded.map(article => [article.id, editorialArticle(article)]));
    for (const [key, row] of this.history) if (temporal(row.observedAt) < cutoff) this.history.delete(key);
  }
  ingest(values = [], { lane = "editorial", awarenessMode = "off" } = {}) {
    const now = new Date(this.now()).toISOString(); let accepted = 0; const collected = [];
    for (const raw of values) {
      if (!allowedArticle(raw)) continue;
      const reference=withdrawn(raw) && !raw.url && raw.id ? this.resolveItem(raw.id) : null;
      const incoming=reference?{...reference,...raw,title:reference.title,url:reference.url}:raw;
      const classified = classifyRssArticle(incoming);
      const article = permittedArticle({ ...incoming, topicTags:classified.topicTags, publicationStatus:undefined, ...resolveEditorialIdentity(incoming), classification:classified.classification, threatLevel:raw.threatLevel || classified.threatLevel, sourceId: raw.sourceId || raw.source?.sourceId || raw.provenance?.sourceId, sourceName: raw.sourceName || raw.source?.name,
        publisher: raw.publisher || raw.source?.publisher, topics: raw.topics || raw.source?.topics }, now);
      if (!article.title) continue;
      const legacyUrl=legacyCanonicalUrl(article.url);
      article.url=canonicalizeArticleUrl(legacyUrl)||null;
      const identity=articleIdentity({...raw,url:article.url});
      if(!article.url)article.publicationKey=identity;
      article.countryMentions = [...new Set([...(article.countryMentions || []), ...classified.countryMentions])];
      const id=reference?.id||publicationKey(this,article,legacyUrl,identity);
      const previous = reference||this.records.get(id);
      if (withdrawn(previous)) {
        // Retrying an old response must not revive the text or create a
        // fourth revision. Keep the newly confirmed aliases only.
        this.records.set(id,{...previous,originalIds:[...new Set([...(previous.originalIds||[]),raw.id,identity].filter(Boolean))]});
        accepted++;
        continue;
      }
      if(withdrawn(raw))article.publicationStatus='withdrawn';
      else if(raw.publicationStatus==='published')article.publicationStatus='published';
      else if(previous?.publicationStatus)article.publicationStatus=previous.publicationStatus;
      const provenance = { provider: article.provider || "unknown", sourceId: article.sourceId || null, publisher: article.publisher || article.sourceName || null, url: article.url, ...article.provenance };
      const provenanceByKey = new Map((previous?.provenances || []).map(p => [hash([p.provider, p.sourceId || p.publisher, p.url]), p]));
      provenanceByKey.set(hash([provenance.provider, provenance.sourceId || provenance.publisher, provenance.url]), provenance);
      if (previous?.url && !article.url) article.url=previous.url;
      if (previous?.publicationKey) article.publicationKey=previous.publicationKey;
      else if (previous?.url && article.publicationKey) article.publicationKey=articleIdentity(previous);
      const record = { ...article, id, originalIds: [...new Set([...(previous?.originalIds || []), raw.id, ...(!article.url||guidWitness(article)?[identity]:[]), ...(raw.aliases || [])].filter(Boolean))],
        // The primary discovery route is stable. Additional feeds remain in
        // provenances; polling a known route is not another editorial revision.
        discoverySourceId: previous?.discoverySourceId || article.discoverySourceId || null,
        sourceRole: raw.sourceRole || raw.role || raw.source?.role || previous?.sourceRole || null,
        artwork: artwork({...raw,sourceId:article.sourceId}),
        leadImageUrl: safeUrl(raw.leadImageUrl || raw.imageUrl || raw.urlToImage) || previous?.leadImageUrl || null,
        analysisFeatures: editorialArticle(raw).analysisFeatures || previous?.analysisFeatures || null,
        receivedAt: previous?.receivedAt || article.receivedAt, archiveFirstSeenAt: previous?.archiveFirstSeenAt || now, archiveLastSeenAt: now,
        revision: previous?.revision || 0, provenances: [...provenanceByKey.values()],
        topics: [...new Set([...(article.topics || []), ...(article.topicTags || [])])],
        countryMentions: [...new Set(article.countryMentions)] };
      // La política más restrictiva prevalece entre duplicados del mismo artículo.
      if (!permitsExcerpt(record) || (previous && !permitsExcerpt(previous))) {
        const safe=permitsExcerpt(record)?classifyRssArticle({...incoming,usagePolicy:minimumPolicy}):classified;
        record.excerpt=null;
        record.usagePolicy=minimumPolicy;
        record.countryMentions=safe.countryMentions;
        record.topicTags=safe.topicTags;
        record.topics=[...new Set([...(article.topics || []), ...safe.topicTags])];
        if (permitsExcerpt(incoming) || permitsExcerpt(previous)) {
          record.classification=classificationProjection(safe.classification);
          record.threatLevel=safe.threatLevel;
          record.analysisFeatures=null;
        }
      }
      if (tightened(previous,record)) {
        this.snapshots.clear();
        this.rightsEpoch=(this.rightsEpoch||0)+1;
      }
      this.preparePermittedExcerpt?.(raw,record,previous);
      // SQLite search points at immutable revisions. Keep the newly validated
      // date searchable, but do not turn a clock change into editorial news.
      const legacyFuture=previous?.provenance?.publishedAtQuality==='future'&&!previous.provenance.sourceDate;
      const contentBefore=legacyFuture?{...previous,provenance:{...previous.provenance,sourceDate:record.provenance.sourceDate}}:previous;
      const changed = !previous || hash(pickSemantic(record)) !== hash(pickSemantic(previous));
      const contentChanged = !previous || hash(pickContent(record)) !== hash(pickContent(contentBefore));
      const reevaluated=previous&&!contentChanged&&previous.provenance?.publishedAtQuality!==record.provenance.publishedAtQuality;
      if (withdrawn(record)) record.revisionReason='withdrawal';
      else if (reevaluated) record.revisionReason='date-validation';
      else if (previous && contentChanged) record.revisionReason=raw.revisionReason==='correction'?'correction':'content-change';
      else if(!changed&&previous.revisionReason)record.revisionReason=previous.revisionReason;
      record.contentRevision = (previous ? previous.contentRevision || 1 : 0) + (contentChanged ? 1 : 0);
      record.archiveChangedAt = contentChanged ? now : previous.archiveChangedAt || previous.archiveFirstSeenAt;
      if (changed) { record.revision++; this.revision++; }
      this.records.set(id, record); if (changed&&!reevaluated) collected.push(projectPublication(record)); accepted++;
    }
    this.lastIngestAt = now; if (this.shouldPruneAfterIngest()) this.prune(); this.persist(); this.onIngest?.(collected);
    return { accepted, revision: this.revision };
  }
  shouldPruneAfterIngest() { return this.records.size > this.maxItems; }
  recordContext(snapshot) {
    const row = projectNewsContext(snapshot, new Date(this.now()).toISOString());
    this.history.set(row.bucket, row);
    this.persist();
  }
  getHistory({ from, to }) { return [...this.history.values()].filter(row => (!from || temporal(row.observedAt) >= temporal(from)) && (!to || temporal(row.observedAt) <= temporal(to))).sort((a, b) => a.observedAt.localeCompare(b.observedAt)); }
  coverage(filters = {}) {
    const values = [...this.records.values()]; const dates = values.map(article => temporal(article.publishedAt)).filter(value => value !== null);
    const received = values.map(article => temporal(article.receivedAt)).filter(value => value !== null);
    const iso = values => values.length ? new Date(Math.min(...values)).toISOString() : null;
    const newest = values => values.length ? new Date(Math.max(...values)).toISOString() : null;
    const retainedSince = new Date(Math.max(temporal(this.startedAt), this.now() - this.retentionDays * DAY)).toISOString();
    return { retentionDays: this.retentionDays, startedAt: this.startedAt, retainedSince, lastIngestAt: this.lastIngestAt, totalStored: values.length, oldest: iso(dates), newest: newest(dates), oldestReceivedAt: iso(received), newestReceivedAt: newest(received),
      requestedWindow: { from: filters.from || null, to: filters.to || null, timeField: filters.timeField || "publishedAt" },
      partial: !filters.from || temporal(filters.from) < temporal(retainedSince) || Boolean(this.capacityPrunedAt), acquisitionContinuity: "unknown", capacityPrunedAt: this.capacityPrunedAt, recoveryStatus: this.recoveryStatus,
      meaning: "collected permitted metadata; never all Internet news", unknownPublicationCount: values.filter(article => !article.publishedAt).length };
  }
  witnessTargets(witness){
    const ids=[];
    for(const article of this.records.values()){
      if(guidWitness(article)===witness)ids.push(article.id);
      if(ids.length===2)break;
    }
    return ids;
  }
  aliasTargets(alias){
    const ids=[];
    for(const article of this.records.values()){
      if(article.originalIds?.includes(alias))ids.push(article.id);
      if(ids.length===2)break;
    }
    return ids;
  }
  resolveItem(id){
    const direct=this.records.get(id);
    if(direct)return direct;
    const aliases=this.aliasTargets(id);
    if(aliases.length>1)throw new AppError("Alias de noticia ambiguo. Consultar por ID de archivo.",409,"NEWS_ALIAS_AMBIGUOUS");
    return aliases.length?this.records.get(aliases[0]):undefined;
  }
  getItem(id) {
    const value = this.resolveItem(id);
    if (!value) throw new AppError("Artículo no disponible dentro de la retención del archivo.", 404, "NEWS_ITEM_NOT_FOUND");
    return { article: structuredClone(projectPublication(value)), coverage: this.coverage(), revision: this.revision, warnings: ["No se devuelve texto completo; las fuentes duplicadas no son corroboraciones independientes."] };
  }
  cleanupSnapshots() {
    for (const [id, snapshot] of this.snapshots) if (snapshot.expiresAt <= this.now()) this.snapshots.delete(id);
  }
  cursor(id, offset) {
    const encoded = Buffer.from(JSON.stringify({ id, offset })).toString("base64url");
    return `${encoded}.${createHmac("sha256", this.cursorKey).update(encoded).digest("base64url")}`;
  }
  decodeCursor(cursor) {
    try {
      const [encoded, signature, extra] = cursor.split(".");
      const value = JSON.parse(Buffer.from(encoded, "base64url").toString());
      if (extra || !Number.isInteger(value.offset) || value.offset < 0 || typeof value.id !== "string") throw new Error();
      if (!this.snapshots.has(value.id)) throw new AppError("La revisión del cursor ha caducado o el backend se reinició; reiniciar la búsqueda.", 410, "CURSOR_EXPIRED");
      const expected = createHmac("sha256", this.cursorKey).update(encoded).digest(); const presented = Buffer.from(signature || "", "base64url");
      if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) throw new Error();
      return value;
    } catch (error) { if (error instanceof AppError) throw error; throw new AppError("Cursor inválido.", 400, "INVALID_CURSOR"); }
  }
  search(input = {}) {
    this.cleanupSnapshots();
    const { limit = 20, maxBytes = 262144, cursor, ...rawFilters } = input;
    const filters = normalizeNewsFilters(rawFilters);
    let id, offset = 0, snapshot;
    if (cursor) {
      ({ id, offset } = this.decodeCursor(cursor)); snapshot = this.snapshots.get(id);
      if (Object.keys(rawFilters).length && hash(filters) !== snapshot.filterHash) throw new AppError("Los filtros no pueden cambiar dentro de una revisión paginada.", 400, "CURSOR_FILTER_MISMATCH");
    } else {
      const field = filters.timeField || "publishedAt";
      const matched = [...this.records.values()].flatMap(value => {
        if (withdrawn(value)) return [];
        const article=projectPublication(value);
        const reasons = [];
        if (filters.countries?.length) {
          const matching = article.countryMentions.filter(iso => filters.countries.includes(iso));
          if (!matching.length) return [];
          reasons.push(...matching.map(iso => ({ kind: "country", method: "country-tag-or-detection", evidence: iso })));
        }
        const text = `${article.title} ${article.excerpt || ""}`.toLowerCase();
        if (filters.q && !text.includes(filters.q.toLowerCase())) return [];
        if (filters.topics?.length && !filters.topics.some(topic => (article.topics || []).includes(topic))) return [];
        if (filters.providers?.length && !article.provenances.some(p => filters.providers.includes(p.provider))) return [];
        if (filters.sources?.length && !article.provenances.some(p => filters.sources.includes(p.sourceId) || filters.sources.includes(p.publisher))) return [];
        const timestamp = temporal(article[field]);
        if ((filters.from || filters.to) && (timestamp === null || (filters.from && timestamp < temporal(filters.from)) || (filters.to && timestamp > temporal(filters.to)))) return [];
        if (filters.q) reasons.push({ kind: "text", method: "case-insensitive-text", evidence: filters.q });
        if (filters.topics?.length) reasons.push({ kind: "topic", method: "collected-topic-tag", evidence: filters.topics.filter(topic => article.topics.includes(topic)).join(", ") });
        return [{ ...article, matchReasons: reasons }];
      }).sort((a, b) => (temporal(b[field]) ?? temporal(b.receivedAt) ?? 0) - (temporal(a[field]) ?? temporal(a.receivedAt) ?? 0) || a.id.localeCompare(b.id));
      while (this.snapshots.size >= this.maxSnapshots || [...this.snapshots.values()].reduce((sum, row) => sum + row.articles.length, 0) + matched.length > this.maxSnapshotItems) {
        if (!this.snapshots.size) throw new AppError("El resultado excede la capacidad de revisiones; acotar la ventana.", 413, "SNAPSHOT_TOO_LARGE");
        this.snapshots.delete(this.snapshots.keys().next().value);
      }
      id = randomUUID(); snapshot = { articles: matched, filterHash: hash(filters), revision: this.revision, expiresAt: this.now() + this.cursorTtlMs, coverage: this.coverage(filters) }; this.snapshots.set(id, snapshot);
    }
    if (offset > snapshot.articles.length) throw new AppError("Cursor fuera del resultado.", 400, "INVALID_CURSOR");
    const data = { articles: [], total: snapshot.articles.length, hasMore: false, nextCursor: null, revision: snapshot.revision, snapshotId: id, cursorExpiresAt: new Date(snapshot.expiresAt).toISOString(), coverage: snapshot.coverage,
      quality: { syntheticCount: snapshot.articles.filter(article => article.synthetic || article.dataMode === "synthetic").length, staleCount: snapshot.articles.filter(article => article.dataMode === "stale" || article.provenance?.stale).length },
      warnings: ["Archivo de metadata y extractos autorizados; no es cobertura completa de Internet.", "La fecha de publicación desconocida queda fuera de ventanas publishedAt; consultar receivedAt de forma explícita.", ...(snapshot.coverage.partial ? ["La cobertura solicitada es parcial por activación, retención o capacidad."] : [])] };
    while (data.articles.length < limit && offset + data.articles.length < snapshot.articles.length) {
      data.articles.push(snapshot.articles[offset + data.articles.length]);
      const next = offset + data.articles.length; data.hasMore = next < snapshot.articles.length; data.nextCursor = data.hasMore ? this.cursor(id, next) : null;
      if (wireSize(data) > maxBytes - 512) { data.articles.pop(); break; }
    }
    const next = offset + data.articles.length; data.hasMore = next < snapshot.articles.length; data.nextCursor = data.hasMore ? this.cursor(id, next) : null;
    if (!data.articles.length && data.hasMore) throw new AppError("Un artículo no cabe en el presupuesto de salida; aumentar maxBytes sin avanzar el cursor.", 413, "NEWS_ITEM_TOO_LARGE");
    if (wireSize(data) > maxBytes - 512) throw new AppError("La metadata no cabe en el presupuesto de salida.", 413, "OUTPUT_TOO_LARGE");
    return structuredClone(data);
  }
}
function pickContent(article) { return { title: article.title, excerpt: article.excerpt, publishedAt:suppliedTime(article), publicationStatus:article.publicationStatus,
  updatedAt:article.provenance?.publishedAtBasis==='updated'?article.provenance.sourceDate?.instant??article.updatedAt:article.updatedAt,...(article.permittedExcerptHash?{permittedExcerptHash:article.permittedExcerptHash}:{}) }; }
function pickSemantic(article) { return { ...pickContent(article), excerptAllowed:permitsExcerpt(article), publishedAtValidated:article.publishedAt, updatedAtValidated:article.updatedAt, dateQuality:article.provenance?.publishedAtQuality, publisherId:article.publisherId, publisherResolution:article.publisherResolution, transportProvider:article.transportProvider, discoverySourceId:article.discoverySourceId, originChainId:article.originChainId, classification:article.classification, synthetic: article.synthetic, dataMode: article.dataMode, analysisFeatures: article.analysisFeatures, sourceTopics:article.sourceTopics,itemCategories:article.itemCategories, topics: article.topics, countryMentions: article.countryMentions, provenances: article.provenances?.map(p => ({ provider: p.provider, sourceId: p.sourceId, publisher: p.publisher, url: p.url })) }; }
