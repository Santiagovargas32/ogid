import {radarMentions} from '../services/news/newsClassification.js';
import {withdrawn,projectPublication} from '../services/news/publicationRights.js';
import {AppError} from '../utils/error.js';
import {editorialArticle} from '../services/news/editorialData.js';
import { FrozenRows } from "./frozenRows.js";
import {PayloadCache,physicalPages} from "./sqlitePayloadPages.js";
export {physicalPages} from "./sqlitePayloadPages.js";
import { compareNews } from "../utils/newsOrder.js";
import {previewKey} from '../services/news/rssDeduplicator.js';
import { publicationDate, articleIdentity } from "../services/news/articleIdentity.js";
import { dateTimeFormatter } from "../utils/dateTimeFormat.js";
import { stableHash } from "../utils/stableHash.js";
import { normalizeArticles } from "../services/normalizeService.js";
import { buildIntelNewsSelection } from "../services/news/newsSelectionService.js";
import { classifyRssArticle } from "../services/news/rssClassifier.js";
import { CountryRiskAccumulator, classifyTrend } from "../services/riskEngineService.js";
import { filterNewsBySources } from "../utils/filters.js";
import Database from "better-sqlite3";
import { readMeta } from "./sqlRepositories.js";
import {restoreArticleObservation} from './articleObservations.js';

const HOUR = 3600000;
const positive = (value, fallback, max = 10000) => Math.min(max, Math.max(1, Number(value) || fallback));

// Keep high-priority headlines in the bounded cut even if publisher diversity
// would evict them. Both the initial projection and subsequent reads use it.
export function radarSelection(candidates, selected, limit) {
  const priority=candidates.filter(row=>row.provider==='rss' && row.dataMode==='observed' &&
    row.publishedAtQuality==='source' && (!row.classification?.modality || row.classification.modality==='reported') && ['critical','elevated'].includes(row.threatLevel))
    .sort((a,b)=>compareNews(a,b,'recent'));
  const ids=new Set(priority.map(row=>row.id));
  return [...priority,...selected.filter(row=>!ids.has(row.id))].slice(0,limit);
}

// Retain bounded, versioned payloads across read transactions. Model loading can
// evict the OS file cache; unchanged archive rows must not require another cold
// HDD traversal on every minute or small acquisition revision.
export function newsDayStart(now, timeZone = "Europe/Madrid") {
  const parts = dateTimeFormatter("en-GB", { timeZone, year:"numeric", month:"2-digit", day:"2-digit" }).formatToParts(new Date(now));
  const date = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const midnight = Date.UTC(Number(date.year), Number(date.month)-1, Number(date.day));
  let instant = midnight;
  const formatter = dateTimeFormatter("en-GB", { timeZone, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23" });
  for (let i=0; i<4; i++) {
    const local = Object.fromEntries(formatter.formatToParts(new Date(instant)).map(part => [part.type, part.value]));
    const represented = Date.UTC(Number(local.year), Number(local.month)-1, Number(local.day), Number(local.hour), Number(local.minute), Number(local.second));
    const correction = midnight-represented;
    instant += correction;
    if (!correction) break;
  }
  return new Date(instant).toISOString();
}

// All scans/ranking run in the storage worker. Only bounded projections leave it.
// Risk is accumulated over every eligible daily article, before selection limits.
export class SqlNewsCorpus {
  constructor(archive, config = {}) {
    this.archive = archive;
    this.config = config;
    this.cache = new Map();
    this.inFlight = new Map();
    this.feedViews = new WeakMap();
    this.payloadCache=new PayloadCache(config.payloadCacheBytes ?? 64*1024*1024);
  }

  close(){this.payloadCache.clear();this.cache.clear();}

  epoch() { return readMeta(this.archive.db,'news.meta',{}).rightsEpoch||0; }
  checkRights(epoch) {
    if (epoch!==this.epoch()) throw new AppError('Actualizar lectura por cambio de permisos.',409,'NEWS_RIGHTS_CHANGED');
  }

  async read({ now = this.archive.now(), windowHours = this.config.candidateWindowHours || 36, countries = this.config.watchlistCountries || [], sources = [], awarenessMode = "off" } = {}) {
    const hours = positive(windowHours, 36, 336);
    const epoch=this.epoch();
    const key = stableHash([epoch,this.archive.revision, Math.floor(now/60000), hours, [...countries].sort(), [...sources].sort(), awarenessMode]);
    if (this.cache.has(key)) return this.cache.get(key);
    if (this.inFlight.has(key)) return this.inFlight.get(key);
    const task = this.scan({ now, hours, countries, viewSources:sources, awarenessMode }).then(result => {
      this.checkRights(epoch);
      this.cache.set(key, result);
      while (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value);
      this.lastDiagnostics = result.meta;
      return result;
    }).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, task);
    return task;
  }

  async scan({ now, hours, countries, viewSources, awarenessMode }) {
    const light=this.config.lightRadar;
    const stages=light?['news.normalize','news.classify','news.select']:['news.normalize','news.classify','news.risk','news.select'];
    for(const id of stages)this.config.progress?.(id,'running');
    const reader=new Database(this.archive.db.name,{readonly:true,timeout:1500}),frozen=new FrozenRows();
    let captureMs=0;
    try {
      reader.pragma("query_only=ON");reader.exec("BEGIN");
      const started = performance.now(), capturedMeta=readMeta(reader,"news.meta",{revision:this.archive.revision}),revision=capturedMeta.revision;
      const asOf = new Date(now).toISOString(), dayStart = newsDayStart(now, this.config.dayTimeZone || "Europe/Madrid");
      const displayFrom=this.config.rollingFeedHours
        ?new Date(now-Math.min(this.config.rollingFeedHours,hours)*HOUR).toISOString():dayStart;
      const from = new Date(Math.min(now-hours*HOUR, Date.parse(dayStart))).toISOString();
      const analyzeLimit = positive(this.config.analyzeLimit, 3000), displayLimit = positive(this.config.displayLimit, 40, 200);
      const selectionOptions = { liveRadar:light, now:new Date(now), watchlistCountries:countries, candidateWindowHours:hours, analyzeLimit, displayLimit, maxPerSource:this.config.maxPerSource || 3, maxSimilarHeadline:this.config.maxSimilarHeadline || 1, ensureCountryCoverage:true, fillAvailable:true,memo:new WeakMap() };
      const risk = light?null:new CountryRiskAccumulator(asOf), seen = new Set(), recent = new Map(), countryLeaders = new Map();
      let geo = [], daily = [], diverseDay = [], batch = [], scanned = 0, eligible = 0, dailyCount = 0, displayCandidateCount = 0, geoCount = 0, duplicateCount = 0, latestGeopoliticalPublishedAt = null;
      const providerCounts = {}, sources = new Set();
      const rankBatch = () => {
        const geopolitical = batch.filter(article => article.countryMentions?.length ||
          (light && article.topicTags?.some(topic=>topic!=='economics')));
        geoCount += geopolitical.length;
        for(const article of geopolitical) if(!latestGeopoliticalPublishedAt || article.publishedAt>latestGeopoliticalPublishedAt) latestGeopoliticalPublishedAt=article.publishedAt;
        for (const article of geopolitical) if (article.publishedAt >= dayStart) { risk?.add(article); dailyCount++; }
        geo = buildIntelNewsSelection({ ...selectionOptions, articles:[...geo, ...geopolitical] }).signalCorpus;
        const dayCandidates=filterNewsBySources(geopolitical.filter(article=>article.publishedAt>=displayFrom && (!countries.length || article.countryMentions.some(country=>countries.includes(country)))),viewSources);
        displayCandidateCount+=dayCandidates.length;
        diverseDay=buildIntelNewsSelection({...selectionOptions,articles:[...diverseDay,...dayCandidates]}).displaySelection;
        const rankedDay = buildIntelNewsSelection({ ...selectionOptions, articles:[...daily, ...dayCandidates], analyzeLimit:Math.max(analyzeLimit, displayLimit*20) });
        daily = rankedDay.signalCorpus;
        for (const article of rankedDay.displaySelection) for (const country of article.countryMentions || []) {
          if (!countries.includes(country)) continue;
          const previous = countryLeaders.get(country);
          if (!previous || article.analysisScore > previous.analysisScore) countryLeaders.set(country, article);
        }
        batch = [];
      };
      // Publication index bounds the scan. No pagination snapshots, full archive
      // hydration, or synchronous writes are created by this read.
      const captureStarted=performance.now();
      // SQLite sorts only covering-index metadata, and can spill it to disk.
      // Stream payloads globally by rowid; do not hydrate all references in JS.
      const references=reader.prepare(`SELECT rowid,revision,last_seen_at,article_id,
        row_number() OVER (ORDER BY published_at DESC,article_id DESC)-1 AS semantic_order
        FROM articles INDEXED BY articles_projection_window WHERE published_at>=? AND published_at<=? ORDER BY rowid`).iterate(from,asOf);
      const locations=[],observation=reader.prepare('SELECT * FROM article_observations WHERE article_id=?');
      function* observedReferences(){for(const ref of references){const current=observation.get(ref.article_id)||null;yield {...ref,observation:current,payload_version:current?.base_sha256};}}
      for(const row of physicalPages(reader,'articles',observedReferences(),this.payloadCache)){
        locations[row.semantic_order]=frozen.add(row);
        if(performance.now()-captureStarted>30000)throw Object.assign(Error('News capture deadline'),{code:'STORAGE_CAPTURE_TIMEOUT'});
        if(frozen.count%128===0)await new Promise(resolve=>setImmediate(resolve));
      }
      reader.exec("COMMIT");captureMs=performance.now()-captureStarted;
      // Classification/ranking now reads a detached immutable cut. Neither a
      // provider update nor retention can change it; WAL is free to checkpoint.
      // Ranking and duplicate selection retain the original publication order.
      // Random reads here touch only detached scratch data, after releasing WAL.
      for (const location of locations) {
        const row=frozen.get(location);
        scanned++;
        const stored = projectPublication(restoreArticleObservation(row.payload_json,row.observation));
        if (!stored.title?.trim() || !stored.url || stored.synthetic || ["synthetic","fallback","seeded"].includes(stored.dataMode) || stored.provenance?.synthetic) continue;
        const sourcesAllowed = this.config.sourceAllowlist || [], domainsAllowed = this.config.domainAllowlist || [];
        if (sourcesAllowed.length && !sourcesAllowed.some(source => (stored.sourceName || stored.publisher || "").toLowerCase().includes(source.toLowerCase()))) continue;
        let hostname;
        try { const url = new URL(stored.url); if (!["http:","https:"].includes(url.protocol)) continue; hostname=url.hostname.toLowerCase(); } catch { continue; }
        if (domainsAllowed.length && !domainsAllowed.some(domain => hostname===domain || hostname.endsWith(`.${domain}`))) continue;
        const identity = previewKey(stored,recent);
        if (seen.has(identity)) { duplicateCount++; continue; }
        seen.add(identity);
        const article = normalizeArticles([{...stored, description:stored.excerpt || ""}], stored.provider)[0];
        if (!article) continue;
        article.id = stored.id;
        article.countryMentions = [...new Set([...(stored.countryMentions || []), ...article.countryMentions])];
        if(light) article.countryMentions=radarMentions(article.title,article.countryMentions);
        article.leadImageUrl = stored.leadImageUrl || null;
        article.imageUrl = article.leadImageUrl;
        article.revision = stored.revision;
        article.archiveFirstSeenAt=stored.archiveFirstSeenAt;
        article.archiveChangedAt=stored.archiveChangedAt;
        article.contentRevision = stored.contentRevision;
        if(stored.analysisFeatures?.methodVersion === "news-features-v2"){
          article.sentiment=stored.analysisFeatures.sentiment;
          article.conflict=stored.analysisFeatures.conflict;
        }
        article.content = "";
        article.fullText = "";
        eligible++;
        providerCounts[article.provider] = (providerCounts[article.provider] || 0)+1;
        sources.add(article.sourceId || article.sourceName);
        batch.push(article);
        if (batch.length >= 256) { rankBatch(); await new Promise(resolve => setImmediate(resolve)); }
      }
      if (batch.length) rankBatch();
      const displayCandidates = [...new Map([...daily, ...diverseDay, ...countryLeaders.values()].map(article => [article.id,article])).values()];
      const visibleCandidates = displayCandidates.filter(article => !countries.length || article.countryMentions.some(country => countries.includes(country)));
      const selection = buildIntelNewsSelection({...selectionOptions, articles:visibleCandidates});
      if(light)selection.displaySelection=radarSelection(visibleCandidates,selection.displaySelection,displayLimit);
      for(const id of stages)this.config.progress?.(id,"completed",{processed:id==="news.risk"?dailyCount:eligible,discarded:scanned-eligible,revision});
      return { signalCorpus:geo, news:selection.displaySelection, displayCandidates, selectionMeta:selection.selectionMeta,
        riskResult:risk?.finish(),
        meta:{ source:"sqlite", revision, asOf, from, to:asOf, displayFrom, dayStart, dayTimeZone:this.config.dayTimeZone || "Europe/Madrid", windowHours:hours, scannedCount:scanned, eligibleCount:eligible, duplicateCount, dailyCandidateCount:dailyCount, displayCandidateCount, geopoliticalCandidateCount:geoCount, analysisCount:geo.length, displayCount:selection.displaySelection.length, analyzeLimit, displayLimit, analysisTruncated:geoCount>geo.length, riskUsesAllDailyCandidates:!light, providerCounts, sourceCount:sources.size, lastIngestAt:capturedMeta.lastIngestAt || null, latestGeopoliticalPublishedAt,captureMs,capturedBytes:frozen.bytes, durationMs:Math.round(performance.now()-started) } };
    } finally { reader.close();frozen.close(); }
  }

  async readAnalytical({asOf = new Date().toISOString(), windowHours = 48, maxBytes = 64 * 1024 * 1024, awarenessMode = "off",revisionWatermark = null} = {}) {
    const now=Date.parse(asOf),from=new Date(now-windowHours*HOUR).toISOString();
    if(!Number.isFinite(now))throw new Error("Invalid analytical asOf");
    const reader=new Database(this.archive.db.name,{readonly:true,timeout:1500});
    const frozen=new FrozenRows(),locations=[];
    const epoch=this.epoch();
    const rows=[],inputManifest=[];let bytes=0,eligible=0,truncated=false,revision,excluded,legacyAvailabilityCount=0;
    try {
      reader.pragma('query_only=ON');reader.exec('BEGIN');
      revision=readMeta(reader,'news.meta',{}).revision || 0;
      revisionWatermark ??= reader.prepare('SELECT coalesce(max(rowid),0) AS n FROM article_revisions').get().n;
      const rollout=reader.prepare('SELECT applied_at FROM schema_migrations WHERE version=9').get()?.applied_at || asOf;
      // Bound each exclusion by the existing publication index. A conditional
      // SUM over every revision reads the whole historical JSON corpus on boot.
      const available=`r.rowid<=? AND r.observed_at<=? AND NOT EXISTS (SELECT 1 FROM article_revisions newer INDEXED BY article_revisions_available
        WHERE newer.article_id=r.article_id AND newer.observed_at<=? AND newer.rowid<=? AND newer.revision>r.revision)`;
      const bounds=[revisionWatermark,asOf,asOf,revisionWatermark];
      excluded={
        unknownPublicationCount:reader.prepare(`SELECT count(*) AS n FROM article_revisions r INDEXED BY article_revisions_window WHERE json_extract(r.payload_json,'$.publishedAt') IS NULL AND ${available}`).get(...bounds).n,
        futurePublicationCount:reader.prepare(`SELECT count(*) AS n FROM article_revisions r INDEXED BY article_revisions_window WHERE json_extract(r.payload_json,'$.publishedAt')>? AND ${available}`).get(asOf,...bounds).n,
      };
      // Choose each article's last available revision, including corrections that
      // move its publication date out of the requested window. No future revision
      // is substituted for the revision known at inputsAsOf.
      const query=reader.prepare(`SELECT r.rowid,r.observed_at,r.revision,
        row_number() OVER (ORDER BY r.article_id)-1 AS semantic_order
        FROM article_revisions r INDEXED BY article_revisions_window
        WHERE r.rowid<=? AND r.observed_at<=? AND json_extract(r.payload_json,'$.publishedAt')>=?
          AND json_extract(r.payload_json,'$.publishedAt')<=?
          AND NOT EXISTS (SELECT 1 FROM article_revisions newer INDEXED BY article_revisions_available WHERE newer.article_id=r.article_id
            AND newer.observed_at<=? AND newer.rowid<=? AND newer.revision>r.revision)
        ORDER BY r.rowid`);
      const references=query.all(revisionWatermark,asOf,from,asOf,asOf,revisionWatermark);
      for(const row of physicalPages(reader,'article_revisions',references,this.payloadCache)) {
        locations[row.semantic_order]=frozen.add(row);
      }
      reader.exec('COMMIT');
      // Release WAL before applying the unchanged article-id byte budget.
      // Capture bodies globally by physical row order, retaining only narrow
      // scratch locations in memory. No additional business writer is opened.
      const liveParent=reader.prepare('SELECT revision,CASE WHEN revision!=? THEN payload_json END AS body FROM articles WHERE article_id=?');
      for(const location of locations){
        const row=frozen.get(location);
        const past=editorialArticle(JSON.parse(row.payload_json));
        // Ordinary current cuts already include their policy. Historical
        // watermarks require the live parent, without restoring its clocks.
        const current=liveParent.get(past.revision,past.id);
        const stored=projectPublication(past,!current?null:current.revision===past.revision?past:JSON.parse(current.body));
        if(!stored.title?.trim() || !stored.url || stored.synthetic || ['synthetic','fallback','seeded'].includes(stored.dataMode) || stored.provenance?.synthetic)continue;
        eligible++;
        const size=Buffer.byteLength(row.payload_json);
        if(bytes+size>maxBytes){truncated=true;continue;}
        bytes+=size;if(row.observed_at<rollout)legacyAvailabilityCount++;rows.push(stored);inputManifest.push([stored.id,stored.revision,stored.analysisFeatures?.methodVersion || 'permitted-metadata']);
      }
    } finally {reader.close();frozen.close();}
    // Release the WAL snapshot before classification or asynchronous yielding.
    const articles=[];
    for(const stored of rows) {
      const normalized=normalizeArticles([{...stored,description:stored.excerpt || ''}],stored.provider)[0];
      if(normalized){
        const features=stored.analysisFeatures?.methodVersion==='news-features-v2'?stored.analysisFeatures:{};
        articles.push({...normalized,id:stored.id,revision:stored.revision,contentRevision:stored.contentRevision,
          countryMentions:[...new Set([...(stored.countryMentions || []),...(normalized.countryMentions || [])])],
          sentiment:features.sentiment || normalized.sentiment,conflict:features.conflict || normalized.conflict,
          content:'',fullText:'',provenances:stored.provenances});
      }
      if(articles.length%256===0)await new Promise(resolve=>setImmediate(resolve));
    }
    this.checkRights(epoch);
    return {articles,signalCorpus:articles,meta:{source:'sqlite-article-revisions',revision,asOf,from,to:asOf,windowHours,
      eligibleCount:eligible,scannedCount:eligible,analysisCount:articles.length,analysisTruncated:truncated,
      truncationReason:truncated?'analytical-input-byte-budget':null,maxInputBytes:maxBytes,inputBytes:bytes,
      ...excluded,normalizationExcludedCount:rows.length-articles.length,legacyAvailabilityCount,duplicateCount:0,inputManifest:{hash:stableHash(inputManifest),count:inputManifest.length,queryVersion:'article-revisions-asof-v1',revisionWatermark,asOf,from,to:asOf,maxBytes,order:'article_id'},coverageMeaning:'all eligible stored revisions within the byte budget; acquisition continuity unknown',
      sourceCount:new Set(articles.flatMap(a=>(a.provenances || []).map(p=>p.sourceId || p.publisher || p.provider))).size}};
  }

  async getArchiveFeed({countries=[],sources=[],limit=40,page=1,order="recent",q="",windowHours=null}={}) {
    const epoch=this.epoch();
    const boundedLimit=Math.min(500,Math.max(1,Number(limit)||40)),offset=(Math.min(10000,Math.max(1,Number(page)||1))-1)*boundedLimit;
    const reader=new Database(this.archive.db.name,{readonly:true}),frozen=new FrozenRows();const heap=[];const compare=(a,b)=>compareNews(a,b,order);
    const push=value=>{
      if(heap.length<offset+boundedLimit){heap.push(value);let i=heap.length-1;while(i>0){const p=(i-1)>>1;if(compare(heap[i],heap[p])<=0)break;[heap[i],heap[p]]=[heap[p],heap[i]];i=p;}}
      else if(compare(value,heap[0])<0){heap[0]=value;let i=0;for(;;){let next=i;for(const child of [2*i+1,2*i+2])if(child<heap.length&&compare(heap[child],heap[next])>0)next=child;if(next===i)break;[heap[i],heap[next]]=[heap[next],heap[i]];i=next;}}
    };
    let total=0,scanned=0;const cutoff=windowHours?Date.now()-Number(windowHours)*3600000:null,needle=String(q).trim().toLowerCase();
    try{
      reader.exec("BEGIN");const revision=readMeta(reader,"news.meta",{}).revision;
      if(reader.prepare("SELECT count(*) AS n FROM articles").get().n<=offset)return {news:[],meta:{revision,collection:"archive-permitted-metadata",hasMore:false}};
      const captureStarted=performance.now();
      const observation=reader.prepare('SELECT * FROM article_observations WHERE article_id=?');
      for(const row of reader.prepare("SELECT article_id,payload_json FROM articles ORDER BY article_id").iterate()){
        frozen.add({...row,observation:observation.get(row.article_id)||null});
        if(performance.now()-captureStarted>30000)throw Object.assign(Error('Archive capture deadline'),{code:'STORAGE_CAPTURE_TIMEOUT'});
      }
      reader.exec('COMMIT');
      for(const row of frozen.rows()){
        const raw=projectPublication(restoreArticleObservation(row.payload_json,row.observation));scanned++;
        if(withdrawn(raw))continue;
        if(cutoff!==null&&(Date.parse(raw.publishedAt || raw.archiveFirstSeenAt || raw.receivedAt)||0)<cutoff)continue;
        const article={...classifyRssArticle(raw),publishedAt:raw.publishedAt,publishedAtQuality:raw.provenance?.publishedAtQuality||publicationDate(raw.publishedAt).publishedAtQuality,identity:raw.publicationKey||articleIdentity(raw),firstSeenAt:raw.archiveFirstSeenAt || raw.receivedAt,severityOrigin:"rss-classifier-rules"};
        if(countries.length&&!article.countryMentions.some(c=>countries.includes(c)))continue;
        if(!filterNewsBySources([article],sources).length)continue;
        if(needle&&!`${article.title || ""} ${article.excerpt || article.description || ""} ${article.sourceName || ""}`.toLowerCase().includes(needle))continue;
        total++;push(article);if(scanned%256===0)await new Promise(resolve=>setImmediate(resolve));
      }
      this.checkRights(epoch);
      return {news:heap.sort(compare).slice(offset,offset+boundedLimit),meta:{revision,collection:"archive-permitted-metadata",total,page,hasMore:total>offset+boundedLimit,scannedCount:scanned,stored:true}};
    }finally{reader.close();frozen.close();}
  }

  async getLiveFeed({countries=this.config.watchlistCountries || [],sources=[],limit=this.config.displayLimit || 40,includeOlder=false,q="",order="recent",page=1,windowHours=null}={}) {
    if(includeOlder || q || page>1 || windowHours)return this.getArchiveFeed({countries,sources,limit,page,order,q,windowHours});
    const corpus=await this.read({countries,sources,awarenessMode:this.config.awarenessMode || "off"});
    const articles=filterNewsBySources(corpus.displayCandidates.filter(article=>!countries.length || article.countryMentions.some(country=>countries.includes(country))),sources);
    const selection=buildIntelNewsSelection({liveRadar:this.config.lightRadar,articles,watchlistCountries:countries,now:new Date(corpus.meta.asOf),candidateWindowHours:this.config.candidateWindowHours || 36,analyzeLimit:this.config.analyzeLimit || 3000,displayLimit:positive(limit,40,200),maxPerSource:this.config.maxPerSource || 3,maxSimilarHeadline:this.config.maxSimilarHeadline || 1,ensureCountryCoverage:true,fillAvailable:true});
    const news=this.config.lightRadar ? radarSelection(articles,selection.displaySelection,positive(limit,40,200)) : selection.displaySelection;
    return {news:news.sort((a,b)=>compareNews(a,b,order)),meta:{...corpus.meta,filteredDailyCandidateCount:corpus.meta.displayCandidateCount,displayCount:news.length}};
  }

  async getFeed({countries=[], topic="", threat="", limit=120, offset=0, paginate=false,page=1,windowHours, rssOnly=false, awarenessMode=this.config.awarenessMode || "off"} = {}) {
    const corpus = await this.read({windowHours, countries:this.config.watchlistCountries || [], awarenessMode});
    let views=this.feedViews.get(corpus);
    if(!views){views=new Map();this.feedViews.set(corpus,views);}
    const key=stableHash(['admin-feed-v1',[...countries].sort(),topic,threat,rssOnly]);
    let items=views.get(key);
    if(!items){
      const candidates=(rssOnly?corpus.signalCorpus.filter(article=>article.provider==='rss'||article.provider==='rss-aggregate'):corpus.signalCorpus)
        .map(article=>({...classifyRssArticle(article),countryMentions:article.countryMentions}));
      items=candidates.filter(article=>(!countries.length||article.countryMentions.some(country=>countries.includes(country)))&&(!topic||article.topicTags?.includes(topic))&&(!threat||article.threatLevel===threat));
      views.set(key,items);while(views.size>8)views.delete(views.keys().next().value);
    }
    const count=positive(limit,120,10000),totalPages=Math.max(1,Math.ceil(items.length/count)),currentPage=Math.min(Math.max(1,Number(page) || 1),totalPages);
    const start=paginate ? (currentPage-1)*count : Math.max(0,Number(offset) || 0),selected=items.slice(start,start+count);
    return {generatedAt:corpus.meta.asOf, items:selected, ...(paginate ? {pagination:{page:currentPage,pageSize:count,totalPages,totalItems:items.length}} : {}),meta:{...corpus.meta, provider:"sqlite-news", totalItems:items.length, filteredCount:selected.length, stored:true}};
  }
}

export function riskWithPrevious(riskResult, previousCountries = {}) {
  const result = structuredClone(riskResult);
  for (const country of Object.values(result.countries)) country.trend=classifyTrend(country.score-(previousCountries[country.iso2]?.score || 0));
  return result;
}
