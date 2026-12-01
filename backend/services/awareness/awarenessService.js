import {CycleContinuation,isResourcePressure} from '../shared/cycleContinuation.js';
import { awarenessMarketArticles } from "./marketArticles.js";
import {stableHash} from "../../utils/stableHash.js";
import { createHash, randomUUID } from "node:crypto";
import { createLogger } from "../../utils/logger.js";
import { detectCountryMentions } from "../../utils/countryCatalog.js";
import { normalizeArticles } from "../normalizeService.js";
import { providerRuntime } from "../providers/providerRuntime.js";
import { AWARENESS_SOURCES } from "./awarenessCatalog.js";
import { createAwarenessEvent, parseAwarenessSource } from "./awarenessParsers.js";
import { normalizeAwarenessAdmissionState } from "./awarenessStore.js";
import { sourceEventTiming } from "./awarenessEventTime.js";
import { readBoundedBody } from "../shared/boundedResponse.js";

const log = createLogger("backend/services/awareness/awarenessService");
const MAX_RESPONSE_BYTES = 1_000_000;
const SCHEDULER_TICK_MS = 60_000;
const ADAPTIVE_BEFORE_MS = 5 * 60_000;
const ADAPTIVE_AFTER_MS = 30 * 60_000;
const DEFAULT_USER_AGENT = "OGID-awareness/1.0 (+https://localhost; contact: local-operator)";
const DEFAULT_PERSISTENT_403_THRESHOLD = 3;
const DEFAULT_FORBIDDEN_COOLDOWN_MS = 60 * 60_000;
const MAX_FORBIDDEN_COOLDOWN_MS = 24 * 60 * 60_000;
const DIAGNOSTIC_HEADER_NAMES = [
  "content-type",
  "retry-after",
  "server",
  "via",
  "request-id",
  "x-request-id",
  "x-correlation-id",
  "cf-ray",
  "x-akamai-request-id",
  "akamai-grn",
  "x-amz-request-id",
  "x-amzn-requestid",
  "x-amz-cf-id",
  "x-cache",
  "x-cache-status"
];

class Semaphore {
  constructor(limit = 1) { this.limit = Math.max(1, limit); this.active = 0; this.waiters = []; }
  async use(callback) {
    if (this.active >= this.limit) await new Promise((resolve) => this.waiters.push(resolve));
    this.active += 1;
    try { return await callback(); } finally { this.active -= 1; this.waiters.shift()?.(); }
  }
}

function normalizeMode(value = "off") {
  const mode = String(value || "off").trim().toLowerCase();
  return ["off", "shadow", "visible"].includes(mode) ? mode : "off";
}

function normalizeUserAgent(value = DEFAULT_USER_AGENT) {
  const normalized = String(value || "").replace(/[\r\n\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 256);
  return normalized || DEFAULT_USER_AGENT;
}

function resolveSourceRequestUrl(source, nowMs = Date.now()) {
  if (source.urlStrategy !== "fed-month") return source.url;
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: source.timezone || "America/New_York",
    year: "numeric",
    month: "numeric"
  }).formatToParts(new Date(nowMs)).map((part) => [part.type, part.value]));
  const monthDate = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1 + Number(source.monthOffset || 0), 1));
  const month = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(monthDate).toLowerCase();
  return `https://www.federalreserve.gov/newsevents/${monthDate.getUTCFullYear()}-${month}.htm`;
}

function jitteredInterval(intervalMs, random = Math.random) {
  const bounded = Math.max(1_000, Number(intervalMs || 0));
  const jitter = 0.9 + Math.max(0, Math.min(1, Number(random()) || 0)) * 0.2;
  return Math.round(bounded * jitter);
}

function allowedContentType(source, value = "") {
  const type = String(value || "").toLowerCase().split(";")[0].trim();
  if (!type) return false;
  if (source.adapter === "ics") return ["text/calendar", "text/plain", "application/octet-stream"].includes(type);
  if (source.adapter === "rss") return type.includes("xml") || ["application/rss+xml", "application/atom+xml", "text/plain"].includes(type);
  if (source.adapter.endsWith("json")) return type.includes("json");
  return type.includes("html") || type === "text/plain";
}

async function readLimitedBytes(response, maxBytes = MAX_RESPONSE_BYTES) {
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) throw new Error("awareness-response-too-large");
  if (!response.body?.getReader) {
    const value = await response.text();
    if (Buffer.byteLength(value, "utf8") > maxBytes) throw new Error("awareness-response-too-large");
    return new TextEncoder().encode(value);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("awareness-response-too-large");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return merged;
}

async function readLimitedText(response, maxBytes = MAX_RESPONSE_BYTES) {
  return new TextDecoder().decode(await readLimitedBytes(response, maxBytes));
}

function cleanDiagnosticHeader(value) {
  return String(value || "").replace(/[\r\n\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 256);
}

function responseDiagnostic(response, bodyBytes = null, { truncated = false } = {}) {
  const headers = {};
  for (const name of DIAGNOSTIC_HEADER_NAMES) {
    const value = cleanDiagnosticHeader(response.headers?.get?.(name));
    if (value) headers[name] = value;
  }
  const requestId = headers["request-id"] || headers["x-request-id"] || headers["x-correlation-id"] ||
    headers["cf-ray"] || headers["x-akamai-request-id"] || headers["akamai-grn"] ||
    headers["x-amz-request-id"] || headers["x-amzn-requestid"] || headers["x-amz-cf-id"] || null;
  const bytes = bodyBytes instanceof Uint8Array ? bodyBytes : null;
  return {
    headers,
    contentType: headers["content-type"] || null,
    requestId,
    bodySha256: bytes ? createHash("sha256").update(bytes).digest("hex") : null,
    bodyBytes: bytes ? bytes.byteLength : null,
    truncated: Boolean(truncated)
  };
}

function retryAfterMs(value, nowMs = Date.now()) {
  const normalized = String(value || "").trim();
  if (!normalized) return 0;
  if (/^\d+$/.test(normalized)) {
    const duration = Number(normalized) * 1_000;
    return Number.isFinite(duration) ? Math.min(MAX_FORBIDDEN_COOLDOWN_MS, duration) : MAX_FORBIDDEN_COOLDOWN_MS;
  }
  const at = Date.parse(normalized);
  return Number.isFinite(at) ? Math.min(MAX_FORBIDDEN_COOLDOWN_MS, Math.max(0, at - nowMs)) : 0;
}

function eventKindForArticle(article = {}) {
  const categories = article.financial?.domains || article.financialClassification?.categories || article.financialCategories || [];
  if (categories.includes("regulatory")) return "regulatory_filing";
  if (categories.includes("macro")) return "macro_release";
  return "market_moving_news";
}

function importanceForArticle(article = {}, fallback = "low") {
  const band = article.financial?.importance?.band || article.financialClassification?.importance || article.financialImportance;
  if (["critical", "high"].includes(band)) return "high";
  if (band === "medium") return "medium";
  if (band === "low") return "low";
  return fallback;
}

function financialEventFromArticle(article = {}, observedAt = new Date().toISOString()) {
  const sourceRole = article.sourceRole || article.role || "editorial";
  const hybridDomains = Number(article.conflict?.totalWeight || 0) > 0 ? ["geopolitical"] : [];
  const source = {
    sourceId: article.sourceId || `news-${String(article.provider || "unknown").toLowerCase()}`,
    name: article.sourceName || article.publisher || article.provider || "News provider",
    url: article.url,
    adapter: "financial-news-branch",
    kind: eventKindForArticle(article),
    domains: [...new Set(["financial", ...hybridDomains, ...(article.domains || []), ...(article.financial?.domains || [])])],
    role: sourceRole,
    official: sourceRole === "official",
    timezone: "UTC"
  };
  const event = createAwarenessEvent({
    source,
    rawId: article.url || article.id,
    title: article.title,
    summary: article.excerpt || article.description,
    canonicalUrl: article.url,
    publishedAt: article.publishedAt,
    observedAt,
    countries: article.countryMentions || detectCountryMentions(`${article.title || ""} ${article.description || ""}`)
  });
  if (!event) return null;
  return {
    ...event,
    domains: [...new Set(["financial", ...hybridDomains, ...(article.domains || []), ...(article.financial?.domains || []), ...(event.domains || [])])],
    instrumentIds: [...new Set(article.instrumentIds || [])],
    sectors: [...new Set(article.sectors || [])],
    importance: importanceForArticle(article, event.importance),
    claimStatus: source.official ? "source_asserted" : "reported",
    provenance: {
      ...event.provenance,
      sourceArticleId: article.id || null,
      provider: article.provider || null,
      methodVersion: "market-awareness-v1"
    }
  };
}

export class AwarenessService {
  constructor({
    mode = "off",
    store,
    stateManager = null,
    socketServer = null,
    sources = AWARENESS_SOURCES,
    fetchImpl = null,
    now = Date.now,
    random = Math.random,
    timeoutMs = 9_000,
    userAgent = DEFAULT_USER_AGENT,
    globalConcurrency = 2,
    hostConcurrency = 1,
    persistent403Threshold = DEFAULT_PERSISTENT_403_THRESHOLD,
    forbiddenCooldownMs = DEFAULT_FORBIDDEN_COOLDOWN_MS
  } = {}) {
    this.sourceContinuations=new Map();
    this.activePollTurns=new Map();
    this.mode = normalizeMode(mode);
    this.store = store;
    this.stateManager = stateManager;
    this.socketServer = socketServer;
    this.sources = sources;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.random = random;
    this.timeoutMs = timeoutMs;
    this.userAgent = normalizeUserAgent(userAgent);
    this.persistent403Threshold = Math.max(1, Math.round(Number(persistent403Threshold) || DEFAULT_PERSISTENT_403_THRESHOLD));
    this.forbiddenCooldownMs = Math.max(60_000, Number(forbiddenCooldownMs) || DEFAULT_FORBIDDEN_COOLDOWN_MS);
    this.globalSemaphore = new Semaphore(globalConcurrency);
    this.hostConcurrency = hostConcurrency;
    this.hostSemaphores = new Map();
    this.timer = null;
    this.inFlight = null;
    this.stopped = true;
    this.shutdownController = new AbortController();
    this.store?.registerSources?.(sources);
    this.migratePersistentForbiddenBlocks();
    this.syncProjection();
  }

  migratePersistentForbiddenBlocks() {
    const statuses = this.store?.getSnapshot?.({ mode: this.mode, publicView: false })?.sourceStatus || [];
    for (const status of statuses) {
      if (Number(status.httpStatus) !== 403 || Number(status.consecutiveErrors || 0) < this.persistent403Threshold) continue;
      this.store.updateSourceStatus(status.sourceId, {
        admissionState: "blocked",
        enabled: false,
        runtimeBlocked: true,
        blockedReason: "persistent-http-403",
        disabledReason: "persistent-http-403",
        blockedAt: status.blockedAt || status.lastAttemptAt || new Date(this.now()).toISOString(),
        status: "blocked",
        consecutiveForbidden: Math.max(Number(status.consecutiveForbidden || 0), Number(status.consecutiveErrors || 0)),
        nextEligibleAt: null
      });
    }
  }

  hostSemaphore(hostname) {
    if (!this.hostSemaphores.has(hostname)) this.hostSemaphores.set(hostname, new Semaphore(this.hostConcurrency));
    return this.hostSemaphores.get(hostname);
  }

  getSnapshot(filters = {}, { publicView = true, nowMs } = {}) {
    return this.store.getSnapshot({ mode: this.mode, filters, publicView, nowMs });
  }

  resourceStatus(){return {resourcePending:Boolean(this.resourceDeferred),pendingSources:this.sourceContinuations.size,code:this.resourceDeferred?'STORAGE_RESOURCE_PRESSURE':null,phase:this.resourceDeferred?this.lastResourcePhase || 'admission':null,reason:this.resourceDeferred?this.lastResourceReason || null:null,state:this.admission?.status().state || 'normal'};}

  getAdminSnapshot() {
    return this.getSnapshot({}, { publicView: false });
  }

  getMarketArticles() {
    if (this.mode !== "visible") return [];
    const snapshot = this.getSnapshot({}, { publicView: true });
    return awarenessMarketArticles(snapshot);
  }

  getGeopoliticalArticles() {
    if (this.mode !== "visible") return [];
    const snapshot = this.getSnapshot({}, { publicView: true });
    return snapshot.recent
      .filter((event) => (["released", "updated"].includes(event.status) || (event.kind === "maritime_alert" && event.status === "live")) && event.publishedAt && (event.domains || []).some((domain) => ["geopolitical", "security"].includes(domain)))
      .map((event) => {
        const article = normalizeArticles([{
          provider: "awareness",
          source: {
            name: event.source?.name || "Official awareness source",
            sourceId: event.source?.sourceId || null,
            role: event.source?.role || "official",
            publisher: event.source?.name || null
          },
          sourceId: event.source?.sourceId || null,
          sourceRole: event.source?.role || "official",
          role: event.source?.role || "official",
          publisher: event.source?.name || null,
          title: event.title,
          description: event.summary,
          content: event.summary,
          url: event.canonicalUrl,
          publishedAt: event.publishedAt,
          instrumentIds: event.instrumentIds || [],
          provenance: {
            ...event.provenance,
            awarenessEventId: event.eventId,
            awarenessRevision: event.revision,
            claimStatus: event.claimStatus
          }
        }], "awareness")[0];
        return article ? {
          ...article,
          id: event.eventId,
          domains: [...new Set(["geopolitical", ...(event.domains || []), ...(article.domains || [])])]
        } : null;
      })
      .filter(Boolean);
  }

  syncProjection() {
    const snapshot = this.getSnapshot({}, { publicView: true });
    this.stateManager?.setAwareness?.(snapshot);
    return snapshot;
  }

  broadcast(changed = [], { backfill = false, trigger = null } = {}) {
    const snapshot = this.syncProjection();
    const admissions = new Map(this.getAdminSnapshot().sourceStatus.map((status) => [status.sourceId, status.admissionState]));
    const visibleChanged = changed.filter((event) => !admissions.has(event.source?.sourceId) || admissions.get(event.source?.sourceId) === "active");
    if (this.mode === "visible" && visibleChanged.length) {
      this.socketServer?.broadcast?.("awareness:update:v1", {
        ...snapshot,
        changed: visibleChanged,
        delivery: { backfill: Boolean(backfill), trigger }
      }, { awarenessRevision: snapshot.revision });
    }
    return snapshot;
  }

  adaptiveWindowActive() {
    const nowMs = this.now();
    const snapshot = this.getSnapshot({}, { publicView: false });
    return [...snapshot.upcoming, ...snapshot.recent].some((event) => event.importance === "high" && event.scheduledAt && ["scheduled", "live"].includes(event.status) && (() => {
      const delta = Date.parse(event.scheduledAt) - nowMs;
      return delta >= -ADAPTIVE_AFTER_MS && delta <= ADAPTIVE_BEFORE_MS;
    })());
  }

  effectiveInterval(source) {
    return source.adaptivePollIntervalMs && this.adaptiveWindowActive()
      ? source.adaptivePollIntervalMs
      : source.minPollIntervalMs;
  }

  eligibleSources() {
    const nowMs = this.now();
    const statuses = new Map(this.getAdminSnapshot().sourceStatus.map((status) => [status.sourceId, status]));
    return this.sources.filter((source) => {
      const admissionState = statuses.get(source.sourceId)?.admissionState || normalizeAwarenessAdmissionState(source);
      return admissionState === "active" || admissionState === "shadow";
    }).filter((source) => {
      const next = Date.parse(statuses.get(source.sourceId)?.nextEligibleAt || 0);
      return !Number.isFinite(next) || next <= nowMs;
    }).sort((left, right) => right.priority - left.priority || left.sourceId.localeCompare(right.sourceId));
  }

  async request(source, url, headers, redirectCount = 0) {
    const parsed = new URL(url);
    const sourceHosts = new Set([
      source.hostname,
      new URL(source.url).hostname,
      ...(Array.isArray(source.redirectHosts) ? source.redirectHosts : [])
    ].filter(Boolean).map((hostname) => String(hostname).toLowerCase()));
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || !sourceHosts.has(parsed.hostname.toLowerCase())) throw new Error("awareness-url-not-allowed");
    const options = {
      method: "GET",
      headers,
      redirect: "manual",
      retries: 0,
      timeoutMs: this.timeoutMs,
      providerConcurrency: 2,
      hostConcurrency: 1,
      throwHttpErrors: false,
      signal: this.shutdownController.signal,
      bufferResponse: true,
      maxResponseBytes: MAX_RESPONSE_BYTES
    };
    let response;
    try {
    if (this.fetchImpl) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
      const signal = AbortSignal.any([controller.signal, this.shutdownController.signal]);
      try {
        const upstream = await this.fetchImpl(url, { ...options, signal });
        const bytes = await readBoundedBody(upstream, {signal, maxBytes:MAX_RESPONSE_BYTES});
        response = new Response([204,205,304].includes(upstream.status)?null:bytes,{status:upstream.status,statusText:upstream.statusText,headers:upstream.headers});
      } finally { clearTimeout(timeout); }
    } else {
      response = await providerRuntime.fetch(`awareness:${source.sourceId}`, url, options);
    }
    } catch (error) {
      if (error.message === 'response-too-large' || error.cause?.message === 'response-too-large') throw new Error('awareness-response-too-large');
      throw error;
    }
    if (response.status >= 300 && response.status < 400 && response.headers?.get?.("location")) {
      if (redirectCount >= 2) throw new Error("awareness-redirect-limit");
      const redirected = new URL(response.headers.get("location"), url);
      if (redirected.protocol !== "https:" || redirected.username || redirected.password || !sourceHosts.has(redirected.hostname.toLowerCase())) {
        await response.body?.cancel?.().catch?.(() => {});
        throw new Error("awareness-redirect-not-allowed");
      }
      await response.body?.cancel?.().catch?.(() => {});
      return this.request(source, redirected.toString(), headers, redirectCount + 1);
    }
    return response;
  }

  async pollSelected(source,trigger) {
    const sourceId=source.sourceId, coordinator=this.store.pollAdmissions;
    try {
      let continuation=this.sourceContinuations.get(sourceId);
      if (!continuation) {
        const previous=this.store.sourceStatuses.get(sourceId) || {};
        const now=this.now();
        let job=await coordinator.reserve(source,previous,trigger,new Date(now).toISOString());
        if (job.status==='superseded') {
          const saved=await coordinator.notModified.hydrate(job,'skipped');
          return {sourceId,changed:saved.changed,status:'skipped',reason:'newer-confirmed-poll'};
        }
        if (job.status==='complete') {
          if (job.input.poll) return coordinator.notModified.hydrate(job,job.input.poll.outcome);
          return {sourceId,changed:[],status:'skipped',reason:job.input.reason};
        }
        job=await coordinator.claim(job);
        if (['source-fresh','poll-confirm'].includes(job.phase)) {
          return await coordinator.drain(job,()=>this.admission?.assert('heavy'));
        }
        // After a process loss a request authorization has an uncertain network outcome.
        // Honor its recorded cadence before authorizing another HTTP request.
        const due=Date.parse(job.input.nextEligibleAt) || 0;
        if (due>now) return {sourceId,changed:[],status:'pending',nextEligibleAt:job.input.nextEligibleAt};
        continuation=new CycleContinuation(this.pollSteps(source,{job,coordinator}),this.admission);
        this.sourceContinuations.set(sourceId,continuation);
      }
      const result=await continuation.run();
      this.sourceContinuations.delete(sourceId);
      return result;
    } catch(error) {
      if (error.code==='STORAGE_CONTINUATION_BUSY') return {sourceId,changed:[],status:'pending',reason:'claimed'};
      if (!isResourcePressure(error)) {
        this.sourceContinuations.delete(sourceId);
        throw error;
      }
      this.resourceDeferred=true;
      this.lastResourcePhase=this.sourceContinuations.get(sourceId)?.phase || 'admission';
      this.lastResourceReason=error.details?.reason || error.code;
      return {sourceId,changed:[],status:'deferred',code:error.code,phase:this.lastResourcePhase};
    }
  }

  async pollSource(source,trigger='manual-awareness'){
    if (this.store.pollAdmissions?.supports(source.sourceId)) {
      if (!this.activePollTurns.has(source.sourceId)) {
        const task=this.pollSelected(source,trigger).finally(()=>this.activePollTurns.delete(source.sourceId));
        this.activePollTurns.set(source.sourceId,task);
      }
      return this.activePollTurns.get(source.sourceId);
    }
    if(this.store.recoverNotModified){
      try{const recovered=await this.store.recoverNotModified(source.sourceId);if(recovered){const suspended=this.sourceContinuations.get(source.sourceId);if(suspended)await suspended.close();this.sourceContinuations.delete(source.sourceId);return recovered;}}
      catch(error){if(!isResourcePressure(error)&&error.code!=='STORAGE_CONTINUATION_BUSY')throw error;this.resourceDeferred=true;this.lastResourcePhase='source-fresh';this.lastResourceReason=error.details?.reason||error.code;return {sourceId:source.sourceId,changed:[],status:'deferred',code:error.code,phase:'source-fresh'};}
    }
    let continuation=this.sourceContinuations.get(source.sourceId);
    if(!continuation){continuation=new CycleContinuation(this.pollSteps(source),this.admission);this.sourceContinuations.set(source.sourceId,continuation);}
    try{const result=await continuation.run();this.sourceContinuations.delete(source.sourceId);return result;}
    catch(error){
      if(!isResourcePressure(error)){this.sourceContinuations.delete(source.sourceId);throw error;}
      this.resourceDeferred=true;this.lastResourcePhase=continuation.phase;this.lastResourceReason=error.details?.reason;
      log.info('awareness_cycle_deferred',{sourceId:source.sourceId,code:error.code,phase:continuation.phase,reason:error.details?.reason});
      return {sourceId:source.sourceId,changed:[],status:'deferred',code:error.code,phase:continuation.phase};
    }
  }

  pollEligibility(source,job,previous) {
    const sourceId=source.sourceId;
    const state=previous.admissionState || normalizeAwarenessAdmissionState(source);
    if (this.mode==='off' || previous.runtimeBlocked || !['active','shadow'].includes(state)) {
      return {sourceId,changed:[],status:'skipped',reason:'source-ineligible'};
    }
    if (job.input.catalogHash!==stableHash(source) || job.input.basis.completedAt!==(previous.lastPoll?.completedAt || null)) {
      return {sourceId,changed:[],status:'skipped',reason:'selection-superseded'};
    }
    if (Date.parse(previous.nextEligibleAt)>this.now()) {
      return {sourceId,changed:[],status:'pending',nextEligibleAt:previous.nextEligibleAt};
    }
    return null;
  }

  *pollSteps(source,turn=null) {
    let startedAt = this.now();
    let previous = this.store.sourceStatuses.get(source.sourceId) || {};
    let nextEligibleAt;
    if (!turn) {
      const admissionState = previous.admissionState || normalizeAwarenessAdmissionState(source);
      if (admissionState === "blocked" || previous.runtimeBlocked === true) {
        return {sourceId:source.sourceId,changed:[],status:"blocked",error:previous.blockedReason || "awareness-source-blocked"};
      }
      if (!["active","shadow"].includes(admissionState)) {
        return {sourceId:source.sourceId,changed:[],status:admissionState,error:"awareness-source-not-scheduled"};
      }
      nextEligibleAt = new Date(startedAt+jitteredInterval(this.effectiveInterval(source),this.random)).toISOString();
      this.store.updateSourceStatus(source.sourceId,{
        lastAttemptAt:new Date(startedAt).toISOString(),nextEligibleAt,status:"polling",error:null,
        attempts:Number(previous.attempts || 0)+1
      });
    }
    const headers = {
      Accept: source.adapter === "ics" ? "text/calendar,text/plain;q=0.9,*/*;q=0.1" : source.adapter === "rss" ? "application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.1" : source.adapter.endsWith("json") ? "application/json" : "text/html,application/xhtml+xml;q=0.9",
      "User-Agent": this.userAgent
    };
    let diagnostic = null;
    try {
      let ineligible;
      const response = yield {phase:'source-request',kind:'acquisition',work:async () => {
        if (turn) {
          previous=this.store.sourceStatuses.get(source.sourceId) || {};
          ineligible=this.pollEligibility(source,turn.job,previous);
          if (ineligible) {
            if (ineligible.status==='skipped') await turn.coordinator.skip(turn.job,ineligible.reason,previous.nextEligibleAt || null);
            return null;
          }
          startedAt=this.now();
          nextEligibleAt=new Date(startedAt+jitteredInterval(this.effectiveInterval(source),this.random)).toISOString();
          turn.job=await turn.coordinator.begin(turn.job,new Date(startedAt).toISOString(),nextEligibleAt,previous);
          // The writer round-trip can span a pressure or source-state transition.
          const current=this.store.sourceStatuses.get(source.sourceId) || {};
          ineligible=this.pollEligibility(source,turn.job,current);
          if (ineligible || current.etag!==previous.etag || current.lastModified!==previous.lastModified) {
            turn.job=await turn.coordinator.deferUnsent(turn.job);
            if (!ineligible) ineligible={sourceId:source.sourceId,changed:[],status:'pending',reason:'validators-changed'};
            if (ineligible.status==='skipped') await turn.coordinator.skip(turn.job,ineligible.reason,current.nextEligibleAt || null);
            return null;
          }
          try { this.admission?.assert('acquisition'); }
          catch (error) {
            turn.job=await turn.coordinator.deferUnsent(turn.job);
            throw error;
          }
        }
        if (previous.etag) headers['If-None-Match']=previous.etag;
        if (previous.lastModified) headers['If-Modified-Since']=previous.lastModified;
        return this.request(source,resolveSourceRequestUrl(source,startedAt),headers);
      }};
      if (ineligible) return ineligible;
      const latencyMs = Math.max(0, this.now() - startedAt);
      diagnostic = responseDiagnostic(response);
      if (response.status === 304) {
        const completedAt=new Date(this.now()).toISOString();
        const poll={
          attemptedAt: new Date(startedAt).toISOString(),
          completedAt,
          outcome: "not-modified",
          httpStatus: 304,
          latencyMs,
          nextEligibleAt,
          diagnostic
        },patch={
          status: "healthy",
          lastSuccessAt: completedAt,
          httpStatus: 304,
          latencyMs,
          stale: false,
          error: null,
          consecutiveErrors: 0,
          consecutiveForbidden: 0,
          successes: Number(previous.successes || 0) + 1,
          nextEligibleAt
        };
        if (turn) {
          turn.job=yield {phase:'poll-response',kind:'commit',work:()=>turn.coordinator.stage(turn.job,poll,patch)};
          return yield {phase:'source-fresh',work:()=>turn.coordinator.drain(turn.job,()=>this.admission?.assert('heavy'))};
        }
        const fresh = (yield {phase:'source-fresh',work:()=>this.store.commitNotModified
          ? this.store.commitNotModified({sourceId:source.sourceId,poll,patch,validators:{etag:previous.etag||null,lastModified:previous.lastModified||null}})
          : this.store.setSourceStale(source.sourceId,false)});
        if(!this.store.commitNotModified)this.store.recordPoll(source.sourceId,poll,patch);
        return { sourceId: source.sourceId, changed: fresh.changed || [], status: "not-modified" };
      }
      if (!response.ok) {
        try {
          const bodyBytes = (yield {phase:'source-diagnostic',kind:'commit',work:()=>readLimitedBytes(response)});
          diagnostic = responseDiagnostic(response, bodyBytes);
        } catch (diagnosticError) {
          diagnostic = responseDiagnostic(response, null, { truncated: diagnosticError?.message === "awareness-response-too-large" });
        }
        throw Object.assign(new Error(`awareness-upstream-${response.status}`), {
          httpStatus: response.status,
          diagnostic,
          retryAfterMs: retryAfterMs(diagnostic.headers?.["retry-after"], this.now())
        });
      }
      if (!allowedContentType(source, response.headers?.get?.("content-type"))) throw new Error("awareness-content-type-invalid");
      const body = (yield {phase:'source-body',kind:'commit',work:()=>readLimitedText(response)});
      const observedAt = new Date(this.now()).toISOString();
      const events = (yield {phase:'source-parse',work:()=>(this.parseSource || parseAwarenessSource)(body,source,{observedAt})});
      const emptyResultAllowed = source.emptyResultPolicy === "healthy";
      if (!events.length && Number(previous.eventCount || 0) > 0 && !emptyResultAllowed) {
        throw new Error("awareness-parser-empty-after-data");
      }
      const reconciliation = turn ? {deduplicated:0,rejected:0} :
        (yield {phase:'source-persist',work:()=>this.store.reconcile(events, {sourceId:source.sourceId})});
      const timing = sourceEventTiming(events, this.now());
      const outcome = events.length ? "ok" : emptyResultAllowed ? "empty-valid" : "empty";
      const poll={
        attemptedAt: new Date(startedAt).toISOString(),
        completedAt: observedAt,
        outcome,
        httpStatus: response.status,
        latencyMs,
        parsed: events.length,
        deduplicated: reconciliation.deduplicated,
        rejected: reconciliation.rejected,
        nextEligibleAt,
        diagnostic
      },patch={
        status: events.length || emptyResultAllowed ? "healthy" : "degraded",
        lastSuccessAt: observedAt,
        httpStatus: response.status,
        latencyMs,
        etag: response.headers?.get?.("etag") || previous.etag || null,
        lastModified: response.headers?.get?.("last-modified") || previous.lastModified || null,
        ...timing,
        stale: false,
        error: events.length || emptyResultAllowed ? null : "no-events-parsed",
        consecutiveErrors: 0,
        consecutiveForbidden: 0,
        successes: events.length || emptyResultAllowed ? Number(previous.successes || 0) + 1 : Number(previous.successes || 0),
        nextEligibleAt
      };
      if (turn) {
        turn.job=yield {phase:'poll-response',kind:'commit',work:()=>turn.coordinator.stage(turn.job,poll,patch,events)};
        return yield {phase:'source-persist',work:()=>turn.coordinator.drain(turn.job,()=>this.admission?.assert('heavy'))};
      }
      this.store.recordPoll(source.sourceId,poll,patch);
      return { sourceId: source.sourceId, ...reconciliation, status: outcome };
    } catch (error) {
      if (turn && this.shutdownController.signal.aborted) {
        throw Object.assign(Error('Poll interrumpido durante el cierre.'),{code:'STORAGE_CONTINUATION_INTERRUPTED',cause:error});
      }
      // A failed store is not evidence that an upstream source became unhealthy.
      if(/^(STORAGE_|SQLITE_|CONTINUATION_)/.test(error.code || ""))throw error;
      const failures = Number(previous.consecutiveErrors || 0) + 1;
      const forbiddenFailures = Number(error.httpStatus) === 403 ? Number(previous.consecutiveForbidden || 0) + 1 : 0;
      const blocked = Number(error.httpStatus) === 403 && forbiddenFailures >= this.persistent403Threshold;
      const standardCooldownMs = Math.min(6 * 60 * 60_000, this.effectiveInterval(source) * (2 ** Math.max(0, failures - 1)));
      const forbiddenCooldownMs = Number(error.httpStatus) === 403
        ? Math.min(MAX_FORBIDDEN_COOLDOWN_MS, this.forbiddenCooldownMs * (2 ** Math.max(0, forbiddenFailures - 1)))
        : 0;
      const cooldownMs = Math.max(standardCooldownMs, forbiddenCooldownMs, Number(error.retryAfterMs || 0));
      const completedAt = new Date(this.now()).toISOString();
      const failureNextEligibleAt = blocked ? null : new Date(this.now() + cooldownMs).toISOString();
      const poll={
        attemptedAt: new Date(startedAt).toISOString(),
        completedAt,
        outcome: "error",
        httpStatus: error.httpStatus || null,
        latencyMs: Math.max(0, this.now() - startedAt),
        error: String(error.message || "awareness-source-failed").slice(0, 160),
        nextEligibleAt: failureNextEligibleAt,
        diagnostic: error.diagnostic || diagnostic
      },patch={
        status: blocked ? "blocked" : failures >= 3 ? "unhealthy" : "degraded",
        admissionState: blocked ? "blocked" : previous.admissionState || normalizeAwarenessAdmissionState(source),
        enabled: blocked ? false : previous.enabled !== false,
        runtimeBlocked: blocked || previous.runtimeBlocked === true,
        blockedReason: blocked ? "persistent-http-403" : previous.blockedReason || null,
        disabledReason: blocked ? "persistent-http-403" : previous.disabledReason || null,
        blockedAt: blocked ? completedAt : previous.blockedAt || null,
        httpStatus: error.httpStatus || null,
        latencyMs: Math.max(0, this.now() - startedAt),
        stale: true,
        error: String(error.message || "awareness-source-failed").slice(0, 160),
        consecutiveErrors: failures,
        consecutiveForbidden: forbiddenFailures,
        nextEligibleAt: failureNextEligibleAt
      };
      log.warn("awareness_source_failed", {
        sourceId: source.sourceId,
        message: error.message,
        httpStatus: error.httpStatus || null,
        requestId: (error.diagnostic || diagnostic)?.requestId || null,
        blocked
      });
      if (turn) {
        turn.job=yield {phase:'poll-response',kind:'commit',work:()=>turn.coordinator.stage(turn.job,poll,patch)};
        const result=yield {phase:'source-stale',work:()=>turn.coordinator.drain(turn.job,()=>this.admission?.assert('heavy'))};
        return {...result,status:blocked?'blocked':'error',error:error.message};
      }
      this.store.recordPoll(source.sourceId,poll,patch);
      const stale = (yield {phase:'source-stale',work:()=>this.store.setSourceStale(source.sourceId,true)});
      return { sourceId: source.sourceId, changed: stale.changed || [], status: blocked ? "blocked" : "error", error: error.message };
    }
  }

  async runCycle(trigger = "scheduled-awareness") {
    if (this.mode === "off") return { status: "disabled", trigger, snapshot: this.syncProjection() };
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        this.admission?.assert('acquisition');
      } catch(error) {
        if (!isResourcePressure(error)) throw error;
        this.resourceDeferred=true;
        this.lastResourcePhase='admission';
        this.lastResourceReason=error.details?.reason;
        const coordinator=this.store.pollAdmissions;
        if (coordinator) {
          for (const source of this.eligibleSources().filter(item=>coordinator.supports(item.sourceId))) {
            await coordinator.reserve(source,this.store.sourceStatuses.get(source.sourceId) || {},trigger,new Date(this.now()).toISOString());
          }
        }
        log.info('awareness_cycle_deferred',{code:error.code,phase:'admission',reason:error.details?.reason,trigger});
        return {status:'deferred',code:error.code,trigger,snapshot:this.syncProjection()};
      }
      this.resourceDeferred=false;
      const durablePending=await this.store.pendingPollTurns?.()||[];
      const pendingIds=new Set(durablePending.map(j=>j.scope.slice('awareness:'.length)));
      const sources = [...new Map([...this.sources.filter(source=>this.sourceContinuations.has(source.sourceId)||pendingIds.has(source.sourceId)),...this.eligibleSources()].map(source=>[source.sourceId,source])).values()];
      const settled = await Promise.allSettled(sources.map((source) => this.globalSemaphore.use(() =>
        this.hostSemaphore(source.hostname).use(() => this.pollSource(source,trigger),this.shutdownController.signal),this.shutdownController.signal)));
      const failed=settled.find(result=>result.status==="rejected");if(failed)throw failed.reason;
      const results=settled.map(result=>result.value);
      const changed = results.flatMap((result) => result.changed || []);
      const snapshot = this.broadcast(changed, { backfill: trigger === "startup-awareness", trigger });
      log.info("awareness_cycle_completed", { trigger, sourceCount: sources.length, changedCount: changed.length, revision: snapshot.revision, mode: this.mode });
      return { code:this.resourceDeferred?'STORAGE_RESOURCE_PRESSURE':null, status: this.resourceDeferred?'deferred':results.some((result) => ["error", "blocked"].includes(result.status)) ? "partial" : "ok", trigger, results, snapshot };
    })();
    try { return await this.inFlight; } finally { this.inFlight = null;if(this.resourceDeferred&&!this.stopped&&this.admission?.status().state==='normal')queueMicrotask(()=>void this.runCycle('resource-recovered').catch(error=>log.warn('awareness_recovery_failed',{code:error.code}))); }
  }

  prepareFinancialIntent(articles, {trigger, backfill, asOf, corpusRevision}) {
    const observedAt = new Date(this.now()).toISOString();
    return {
      jobId: 'financial-' + randomUUID(),
      context: {observedAt, asOf:asOf || observedAt, corpusRevision:corpusRevision ?? null, trigger, backfill, mode:this.mode},
      items: articles.map(article => ({
        articleId:article.id ?? null, revision:article.revision ?? null,
        contentRevision:article.contentRevision ?? null, articleHash:stableHash(article),
        event:financialEventFromArticle(article, observedAt)
      }))
    };
  }

  resumeFinancial(jobId) {
    return this.store.financialContinuations.resume(jobId,
      () => this.admission?.assert('heavy'),
      (changed, options) => this.broadcast(changed, options));
  }

  async recoverFinancial() {
    const job = await this.store.financialContinuations?.pending();
    if (job) await this.resumeFinancial(job.jobId);
  }

  ingestFinancialArticles(articles = [], { backfill = false, trigger = "financial-news-ingest" } = {}) {
    if (this.mode === "off") return { changed: [], revision: this.getAdminSnapshot().revision };
    const observedAt = new Date(this.now()).toISOString();
    const events = articles.map((article) => financialEventFromArticle(article, observedAt)).filter(Boolean);
    const result = this.store.reconcile(events);
    const publish = value => { this.broadcast(value.changed, { backfill, trigger }); return value; };
    return result?.then ? result.then(publish) : publish(result);
  }

  schedule() {
    if (this.stopped || this.mode === "off") return;
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      try { await this.runCycle("interval-awareness"); }
      catch (error) { if (!this.stopped) log.error("awareness_cycle_failed",{trigger:"interval-awareness",code:error.code || "AWARENESS_CYCLE_FAILED"}); }
      finally { this.schedule(); }
    }, SCHEDULER_TICK_MS);
    this.timer.unref?.();
  }

  async start() {
    if (!this.stopped) return this.inFlight;
    if (this.shutdownController.signal.aborted) this.shutdownController = new AbortController();
    this.stopped = false;
    if (this.mode === "off") return this.syncProjection();
    const result = await this.runCycle("startup-awareness");
    this.schedule();
    return result.snapshot;
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.shutdownController.abort(new DOMException('Awareness shutdown','AbortError'));
    await Promise.allSettled([this.inFlight,...this.activePollTurns.values()]);
    this.deferredAtShutdown=[...this.sourceContinuations].map(([sourceId,continuation])=>({sourceId,phase:continuation.phase,durable:false}));
    let durable=[];
    try{durable=await this.store.pendingPollTurns?.()||[];}
    catch(error){
      // A dead writer cannot verify its ledger. Preserve the primary failure
      // and report uncertainty explicitly instead of claiming zero pending work.
      this.deferredAtShutdown.push({sourceId:null,phase:'source-fresh',durable:false,verification:'unknown',code:error.code||'CONTINUATION_STATUS_UNAVAILABLE'});
      log.warn('awareness_pending_unverified',{code:error.code||'CONTINUATION_STATUS_UNAVAILABLE'});
    }
    for(const job of durable){const sourceId=job.scope.slice('awareness:'.length);this.deferredAtShutdown=this.deferredAtShutdown.filter(item=>item.sourceId!==sourceId);this.deferredAtShutdown.push({sourceId,phase:job.phase,durable:true,jobId:job.jobId,cursor:job.cursor});}
    for(const continuation of this.sourceContinuations.values())await continuation.close();
    this.sourceContinuations.clear();
  }
}

export {
  DEFAULT_USER_AGENT as AWARENESS_DEFAULT_USER_AGENT,
  financialEventFromArticle,
  jitteredInterval,
  normalizeMode as normalizeAwarenessMode,
  normalizeUserAgent as normalizeAwarenessUserAgent,
  resolveSourceRequestUrl
};
