import {saveHours} from '../services/world/hours.js';
import {recordCoverage} from '../services/world/indices.js';
import {pipelineIds,pipelines,stages,providers,restoreEditorialQuotas,editorialSnapshot} from './editorialScope.js';
import {readMeta,writeMeta,sourceRow} from './sqlRepositories.js';

import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { SqlNewsArchive } from "./sqlNewsArchive.js";
import { SqlNewsCorpus } from "./sqlNewsCorpus.js";
import { SqlNewsPipeline } from "./sqlNewsPipeline.js";
import { RssAggregatorService } from "../services/news/rssAggregator.js";
import { AppError } from "../utils/error.js";
import { stableHash } from "../utils/stableHash.js";
import { SqlAwarenessStore, loadAwarenessProjection } from "./sqlAwarenessStore.js";
import apiQuotaTracker from "../services/admin/apiQuotaTrackerService.js";
import { ingestNewsBatches } from "./newsIngestion.js";
import { SqlRssCanonicalState } from "./rssCanonicalState.js";
import { SqlRssArticles } from "./rssArticles.js";
import { checkOperation, committedOperationItems,yieldOperationResources } from "../services/shared/operationContext.js";
import {SituationStore} from './situations.js';
import {ProviderQuotaSnapshot} from './providerQuotaSnapshot.js';
const METHODS={awareness:["parseSource","getSnapshot","reconcile","setSourceStale"],news:["ingest","enrichEditorialPage","sourceAssessments","sourceAssessment","sourceCoverage","sourceDossiers","sourceDossier","sourceDossierDrafts","sourceDossierDraft","comparisons","comparison","comparisonClaim","comparisonChanges","importSourceAssessments","proposeSourceDossier","reviewSourceDossier","reviewComparison","recordContext","search","getItem","getHistory","coverage","getProjection","getFeed","getLiveFeed"],rss:["getSnapshot","refresh"]};
export class BusinessRuntime {
  constructor(db,rpc,emitStage=()=>{},onRestriction){Object.assign(this,{db,rpc,emitStage,onRestriction});this.rssArticles=new SqlRssArticles(this);this.stageStates=new Map();this.stageTimes=new Map();this.services=null;this.rssCursor=0;}
  progress(id,status,details={}) {
    const now=new Date().toISOString(),previous=this.stageStates.get(id) || {};
    if(status==="running")this.stageTimes.set(id,performance.now());
    const stage={enabled:true,queue:0,processed:0,discarded:0,revision:null,...previous,errorCode:null,reason:null,...details,status,
      lastRunAt:status==="running"?now:previous.lastRunAt || now,lastSuccessAt:status==="completed"?now:previous.lastSuccessAt || null,
      durationMs:status==="running"?null:performance.now()-(this.stageTimes.get(id) || performance.now())};
    this.stageStates.set(id,stage);this.emitStage(id,stage);
  }
  close(){this.newsCorpus?.close();this.services?.news.close();this.maintenanceNews?.close();this.maintenanceNews=null;}
  restoreQuotas(){restoreEditorialQuotas(apiQuotaTracker,this.load("provider-quota"));}
  configure(input={}){
    this.analysisOnly=input.analysisOnly === true;
    if(!this.analysisOnly)writeMeta(this.db,'source.configurationEpoch',readMeta(this.db,'source.configurationEpoch',0)+1);
    if(input.requireImport&&!readMeta(this.db,"import.ready",false))throw new AppError("Ejecutar storage:migrate antes de activar el servicio SQL.",503,"STORAGE_IMPORT_REQUIRED");
    if(!input.analysisOnly)this.db.prepare("UPDATE pipeline_runs SET status='failed',completed_at=?,error_code='STORAGE_RESTART_INTERRUPTED' WHERE status='running' AND pipeline_id IN "+pipelines).run(new Date().toISOString());
    if(!input.analysisOnly)this.db.prepare("UPDATE pipeline_stage_state SET status='failed',updated_at=?,state_json=json_set(state_json,'$.status','failed','$.errorCode','STORAGE_RESTART_INTERRUPTED') WHERE status IN ('queued','running') AND "+stages).run(new Date().toISOString());
    this.close();
    this.progress("storage","running",{reason:"configure.services"});
    apiQuotaTracker.reset(input.apiLimits || {});this.restoreQuotas();
    const news=new SqlNewsArchive(this.db,{onRestriction:this.onRestriction,retentionDays:input.newsRetentionDays || 30,analysisOnly:input.analysisOnly});
    this.contextStorage=new AsyncLocalStorage();
    this.defaultContext={snapshot:{},awareness:{mode:input.awarenessMode || "off"}};
    Object.defineProperty(this,"context",{configurable:true,get:()=>this.contextStorage.getStore() || this.defaultContext});
    this.newsCorpus=new SqlNewsCorpus(news,{...input.news,awarenessMode:input.awarenessMode,progress:(...args)=>this.progress(...args)});
    this.newsPipeline=new SqlNewsPipeline(this,news,this.newsCorpus,{...input.news,awarenessMode:input.awarenessMode});
    news.getProjection=(...args)=>this.newsPipeline.getProjection(...args);
    news.getFeed=(...args)=>this.newsPipeline.getFeed(...args);
    news.getLiveFeed=(...args)=>this.newsCorpus.getLiveFeed(...args);
    this.rssAcquisitionContext=new AsyncLocalStorage();
    const rss=new RssAggregatorService({...input.rss,rssFeeds:input.rss?.rssFeeds?.length?input.rss.rssFeeds:input.news?.rssFeeds || [],persistencePath:null,onCollected:async articles=>{
      const options=this.rssAcquisitionContext.getStore() || {awarenessMode:input.awarenessMode};
      await ingestNewsBatches(news,articles,options,count=>{
        if(this.newsPipeline)this.newsPipeline.supplementalDiagnostics={...this.newsPipeline.supplementalDiagnostics,stage:"archiving",persistedCount:count,collectedCount:articles.length};
      });
    }});
    if(input.news?.lightRadar && this.reportTiming && !this.analysisOnly){
      news.onFirstCommit=(rows,committed)=>this.reportTiming(rows.map(a=>({
        id:a.id,source:a.sourceId,cohort:rss.canonicalPipeline.pollCohorts?.get(a.sourceId)??'initial',
        published:a.provenance?.publishedAtQuality==='source'?Date.parse(a.publishedAt):null,
        received:Date.parse(a.receivedAt),committed
      })));
    }
    const canonicalState=new SqlRssCanonicalState(this);
    const canonical=this.analysisOnly?null:canonicalState.load();if(canonical){rss.canonicalPipeline.states=new Map(Object.entries(canonical.states || {}));rss.canonicalPipeline.corpus=canonical.corpus || [];rss.canonicalPipeline.metrics={...rss.canonicalPipeline.metrics,...canonical.metrics};}
    if(input.news?.lightRadar&&!this.analysisOnly){
      // A tiny reservation survives a process exit between a network attempt
      // and the archive commit. Never acknowledge content or validators here.
      for(const {feedId} of rss.canonicalCatalog.feeds){
        const lease=readMeta(this.db,'rss.attempt:'+feedId,null);
        const state=rss.canonicalPipeline.state(feedId);
        if(lease?.lastAttemptAt>(state.lastAttemptAt||0))Object.assign(state,lease);
      }
      rss.canonicalPipeline.reserveAttempt=(id,clocks)=>writeMeta(this.db,'rss.attempt:'+id,clocks);
    }
    rss.canonicalPipeline.persist=selectedIds=>canonicalState.save(rss.canonicalPipeline,selectedIds);
    const savedRss=this.analysisOnly?null:this.load("rss");if(savedRss){rss.lastSnapshot=savedRss;rss.corpus=savedRss.items || [];}
    this.persistedRssSnapshot=savedRss || null;
    if(input.news){
      const generated=this.load("rss-generated") || {};
      this.rssGeneratedCursor=generated.nextOffset || 0;
      this.nextGeneratedCollectAt=generated.nextCollectAt || 0;
    }
    const savedFeedStatus=this.load("rss-feeds");this.rssCursor=savedFeedStatus?.nextFeedOffset || 0;this.rssFeedStatuses=new Map(Object.entries(savedFeedStatus?.feeds || {}));
    this.services={news,rss,awareness:new SqlAwarenessStore(this.db)};
    if(!this.analysisOnly){this.db.prepare("UPDATE pipeline_definitions SET storage_backend='sqlite' WHERE pipeline_id IN "+pipelines).run();writeMeta(this.db,"businessStorage","sqlite");}
    this.progress("storage","running",{reason:"configure.coverage"});
    const coverage=news.coverage();this.progress("storage","completed",{reason:"configure.completed"});
    return {configured:true,coverage};
  }
  save(kind,payload){
    if (!editorialSnapshot(kind) || kind==='pipeline-stage' && !pipelineIds.includes(payload?.id?.split('.')[0]))
      throw new AppError("Unknown editorial snapshot",400,"STORAGE_INVALID_COMMAND");
    const at=new Date().toISOString();
    return this.db.transaction(()=>{
      // Keep the material descriptor and its reference counts stable on a
      // pure revalidation. Both halves share the same transaction and reader.
      let metadataOnly=false;
      if(kind==='rss'){
        const items=payload?.items;
        if(items?.sha256){
          const row=this.db.prepare("SELECT payload_json FROM runtime_snapshots WHERE kind='rss'").get();
          if(row && JSON.stringify(JSON.parse(row.payload_json).items)===JSON.stringify(items)){
            writeMeta(this.db,'rss.check',{sha256:items.sha256,snapshot:{...payload,items:null}});
            metadataOnly=true;
          }
        }
        if(!metadataOnly)this.db.prepare("DELETE FROM runtime_meta WHERE key='rss.check'").run();
      }
      if(!metadataOnly)this.rssArticles.recordReferences(kind,payload);
      if(kind === "pipeline-stage"){
        this.db.prepare("INSERT INTO pipeline_stage_state VALUES(?,?,?,?) ON CONFLICT(stage_id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,state_json=excluded.state_json").run(payload.id,payload.stage.status,at,JSON.stringify(payload.stage));
      } else if(kind === "awareness"){
        for(const s of payload.sourceStatus || []){sourceRow(this.db,s.sourceId,s);this.db.prepare("INSERT INTO awareness_source_status VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET payload_json=excluded.payload_json").run(s.sourceId,JSON.stringify(s));}
        for(const e of payload.events || []){const id=e.source?.sourceId || "awareness";sourceRow(this.db,id,e.source || {});this.db.prepare("INSERT INTO awareness_events VALUES(?,?,?,?,?) ON CONFLICT(event_id) DO UPDATE SET observed_at=excluded.observed_at,revision=excluded.revision,payload_json=excluded.payload_json WHERE awareness_events.revision!=excluded.revision").run(e.eventId,id,e.observedAt || at,e.revision || 1,JSON.stringify(e));}
        writeMeta(this.db,"awareness.revision",Math.max(readMeta(this.db,"awareness.revision",0),payload.revision || 0));
      } else if(["awareness-audit","awareness-poll"].includes(kind)){
        this.db.prepare("INSERT INTO runtime_audit(kind,observed_at,payload_json) VALUES(?,?,?)").run(kind,payload.recordedAt || at,JSON.stringify(payload));
        if(kind==="awareness-poll"){sourceRow(this.db,payload.sourceId);this.db.prepare("INSERT OR IGNORE INTO source_polls VALUES(?,?,?,?,?)").run(`poll-${stableHash(payload).slice(0,40)}`,payload.sourceId,payload.recordedAt,payload.poll.outcome,JSON.stringify(payload.poll));}
      } else if(kind==='provider-quota'){
        (this.quotaSnapshot ||= new ProviderQuotaSnapshot(this.db)).save(payload,at);
      } else if(!metadataOnly) {
        const encoded=JSON.stringify(payload);
        this.db.prepare("INSERT INTO runtime_snapshots VALUES(?,?,?) ON CONFLICT(kind) DO UPDATE SET updated_at=excluded.updated_at,payload_json=excluded.payload_json WHERE runtime_snapshots.payload_json!=excluded.payload_json").run(kind,at,encoded);
      }
      const pipelineId=({awareness:"awareness","awareness-audit":"awareness","awareness-poll":"awareness",rss:"rss","news-collection":"news","news-projection":"news"})[kind];
      if(pipelineId)this.db.prepare("INSERT INTO pipeline_checkpoints VALUES(?,?,?,?) ON CONFLICT(pipeline_id) DO UPDATE SET updated_at=excluded.updated_at,revision=excluded.revision,payload_json=excluded.payload_json").run(pipelineId,at,String(payload?.revision || ""),JSON.stringify({kind,persisted:true}));
      return {persisted:true};
    }).immediate();
  }
  load(kind,options={}){
    if(kind==='radar.restore')return readMeta(this.db,kind,null);
    if(kind==='limits')return apiQuotaTracker.getSnapshot().filter(row=>providers.has(row.provider));
    if(kind==='provider-quota')return (this.quotaSnapshot ||= new ProviderQuotaSnapshot(this.db)).load();
    if(kind==="maintenance-inputs")return this.db.transaction(()=>({
      news:{...readMeta(this.db,"news.meta",{}),hasRecentNews:Boolean(this.db.prepare("SELECT 1 FROM articles INDEXED BY articles_projection_window WHERE published_at>=? AND published_at<=? LIMIT 1").get(new Date(Date.now()-48*3600000).toISOString(),new Date().toISOString()))},awareness:readMeta(this.db,"awareness.revision",0),
      alerts:readMeta(this.db,'alerts.meta',{}).sequence || 0,
      situations:(this.situations ||= new SituationStore(this.db)).status()
    })).deferred();
    if(kind === "awareness")return loadAwarenessProjection(this.db);
    if (!editorialSnapshot(kind)) throw new AppError("Unknown editorial snapshot",400,"STORAGE_INVALID_COMMAND");
    const read=()=>{
      const row=this.db.prepare("SELECT payload_json FROM runtime_snapshots WHERE kind=?").get(kind),value=row?JSON.parse(row.payload_json):null;
      if(kind==='rss'&&value?.items&&!Array.isArray(value.items)){
        const check=readMeta(this.db,'rss.check',null);
        const snapshot=check?.sha256===value.items.sha256 && check?.snapshot || value;
        return {...snapshot,items:this.rssArticles.load(value.items)};
      }
      return value;
    };
    return kind==='rss'?this.db.transaction(read).deferred():read();
  }
  async saveRssSnapshot(snapshot){
    const captured=this.rssArticles.capture(snapshot.items),frozen=structuredClone({...snapshot,items:null});
    const descriptor=await this.rssArticles.stage(captured);
    await yieldOperationResources();checkOperation();
    frozen.items=descriptor;return this.save('rss',frozen);
  }
  async call({service,method,args=[],context,analysisJob,requestId,preparedScenarios}){
    if(service==='situations'&&['list','detail','revisions','changes','status','review','processPage','syncRadar'].includes(method)){
      this.situations ||= new SituationStore(this.db);
      return this.situations[method](...args.map(value=>value===null?undefined:value));
    }
    // The existing writer can enrich metadata without configuring acquisition,
    // recovering unrelated jobs or hydrating analytical services. analysisOnly
    // here disables archive cleanup; the storage contract still requires a writer.
    if(service==='news'&&method==='enrichEditorialPage'){
      const target=this.services?.news || (this.maintenanceNews ||= new SqlNewsArchive(this.db,{analysisOnly:true}));
      const requestHash=stableHash([service,method,args]);
      if(requestId){
        if(!/^[A-Za-z0-9._:-]{1,128}$/.test(requestId))throw new AppError('Identidad inválida.',400,'STORAGE_INVALID_REQUEST_ID');
        const previous=this.db.prepare('SELECT input_hash,result_json FROM storage_commands WHERE request_id=?').get(requestId);
        if(previous){if(previous.input_hash!==requestHash)throw new AppError('Conflicto de idempotencia.',409,'STORAGE_IDEMPOTENCY_CONFLICT');return JSON.parse(previous.result_json);}
      }
      Object.assign(target,readMeta(this.db,'news.meta',{}));
      const before=target.revision;
      try{return this.db.transaction(()=>{
        const value=target.enrichEditorialPage(...args.map(value=>value===null?undefined:value));
        if(requestId)this.db.prepare('INSERT INTO storage_commands VALUES(?,?,?,?,?)').run(requestId,'domain.news.enrichEditorialPage',requestHash,JSON.stringify(value),new Date().toISOString());
        return value;
      }).immediate();}catch(error){target.revision=before;throw error;}
    }
    if(!this.services||!METHODS[service]?.includes(method))throw new AppError("Operación de worker desconocida.",400,"STORAGE_UNKNOWN_OPERATION");
    Object.assign(this.services.news,readMeta(this.db,"news.meta",{}));
    let captured=context || this.defaultContext;
    return this.contextStorage.run(captured,()=>this.services[service][method](...args));
  }
  persistDerived({type,checkpoint,record}){
    if(type==='world-hours'&&this.newsCorpus?.config.lightRadar)return saveHours(this.db,record);
    if(type!=="news-projection")throw new AppError("Invalid projection",400,"STORAGE_INVALID_COMMAND");
    return this.db.transaction(()=>{
      this.save(type,checkpoint);
      // Keep the current checkpoint, but store the analytical history once
      // per distinct input and result, not once per clock tick.
      if(this.newsPipeline?.config.directRssOnly){
        const {methodVersion,riskResult,sourceMode,meta}=record.result;
        const key=stableHash([methodVersion,record.input,meta.revision,meta.dayStart,meta.eligibleCount,
          meta.latestGeopoliticalPublishedAt,sourceMode,Object.values(riskResult.countries).map(({updatedAt,...rest})=>rest)]);
        if(readMeta(this.db,'radar.analysisKey',null)===key)return {confirmed:true};
        writeMeta(this.db,'radar.analysisKey',key);
      }
      this.db.prepare("INSERT OR IGNORE INTO derived_observations VALUES(?,?,?,?)").run(type,stableHash(record),new Date().toISOString(),JSON.stringify(record));
      return {confirmed:true};
    }).immediate();
  }
  rssCatalog(feeds,batch){
    return feeds.map(feed=>{const url=String(feed.url || feed),previous=this.rssFeedStatuses?.get(url);return {...previous,url,label:feed.label || url,enabled:!feed.disabled,status:feed.disabled?"disabled":previous?.status || "not-polled",queriedInCycle:batch.some(candidate=>String(candidate.url || candidate)===url),error:feed.disabled?feed.reason || "feed-disabled":previous?.error || null};});
  }
  updateRssDiagnostics(snapshot){
    const rss=this.services.rss,meta=rss.canonicalPipeline.snapshot().meta;
    const acquisition=snapshot.meta.acquisition;
    if(acquisition?.attempted && this.newsPipeline){
      this.newsPipeline.diagnostics={...this.newsPipeline.diagnostics,lastAttemptAt:new Date(acquisition.lastAttemptAt).toISOString()};
      this.newsPipeline.observeAcquisition(acquisition);
      this.save('news-collection',this.newsPipeline.diagnostics);
    }
    this.rssDiagnostics={stage:'completed',startedAt:acquisition?.lastAttemptAt?new Date(acquisition.lastAttemptAt).toISOString():null,completedAt:snapshot.generatedAt,
      catalogSize:rss.canonicalCatalog.feeds.length,availableFeedCount:meta.feedStatus.filter(feed=>!feed.disabled).length,
      queriedFeedCount:snapshot.meta.queriedFeedCount,catalogStatus:meta.feedStatus.map(feed=>({...feed,enabled:!feed.disabled})),
      feedStatus:snapshot.meta.feedStatus,acquisition,metrics:meta.metrics};
  }
  async fetchRss(input){
    const rss=this.services.rss,feedIds=rss.registerFeeds(input.feeds || []);
    const options={lane:input.lane || 'editorial',awarenessMode:input.awarenessMode || this.defaultContext.awareness.mode};
    const runId=randomUUID(),startedAt=new Date().toISOString();
    this.db.prepare("INSERT INTO pipeline_runs VALUES(?,?,?,?,?,?,?)").run(runId,'rss',startedAt,null,'running','{}',null);
    try{
      const snapshot=await this.rssAcquisitionContext.run(options,()=>rss.refresh({feedIds,timeoutMs:input.timeoutMs,maxFeedsPerCycle:Math.min(input.maxFeedsPerCycle || 18,this.newsCorpus?.config.rssFeedsPerCycle || 18)}));
      checkOperation();
      if(!snapshot.meta.stored && snapshot!==this.persistedRssSnapshot){await this.saveRssSnapshot(snapshot);this.persistedRssSnapshot=snapshot;}
      const feedStatus=snapshot.meta.feedStatus || [];
      this.updateRssDiagnostics(snapshot);
      const catalogStatus=this.rssDiagnostics.catalogStatus;
      if(snapshot.meta.acquisition?.attempted&&this.newsCorpus?.config.lightRadar)recordCoverage(this.db,catalogStatus);
      if(snapshot.meta.acquisition?.attempted)this.save('rss-feeds',{nextFeedOffset:catalogStatus.filter(feed=>feed.lastAttemptAt && feed.enabled).length%Math.max(1,catalogStatus.filter(feed=>feed.enabled).length),feeds:Object.fromEntries(catalogStatus.filter(feed=>feed.lastAttemptAt).map(feed=>[feed.url,feed]))});
      const healthy=snapshot.meta.acquisition?.successfulChecks>0 && feedStatus.every(feed=>['ok','empty','not-modified'].includes(feed.status));
      this.db.prepare("UPDATE pipeline_runs SET completed_at=?,status=?,counts_json=? WHERE run_id=?").run(new Date().toISOString(),healthy?'healthy':'degraded',JSON.stringify({queriedFeeds:feedStatus.length}),runId);
      return {provider:"rss",articles:snapshot.items || [],sourceMeta:{provider:"rss",feedStatus,
        acquisition:snapshot.meta.acquisition,catalogSize:rss.canonicalCatalog.feeds.length,
        queriedFeedCount:snapshot.meta.queriedFeedCount,
        partial:feedStatus.length<rss.canonicalCatalog.feeds.length,acquisitionOwner:"shared-feed-scheduler"}};
    }catch(error){
      this.db.prepare("UPDATE pipeline_runs SET completed_at=?,status='failed',error_code=? WHERE run_id=?").run(new Date().toISOString(),error.code || 'RSS_FETCH_FAILED',runId);throw error;
    }
  }
}
