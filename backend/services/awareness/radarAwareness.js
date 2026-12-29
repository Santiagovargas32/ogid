import {AwarenessService} from './awarenessService.js';
import {AwarenessStore} from './awarenessStore.js';
import {getAwarenessSource} from './awarenessCatalog.js';
import {PipelinePersistence} from '../../storage/pipelinePersistence.js';
import {stableHash} from '../../utils/stableHash.js';
import {canonicalizeArticleUrl} from '../news/articleUrl.js';

import {macroChannels,macroSummary,rotationProgress} from './macroShadow.js';

const DAY=86400000;
export const officialChannels=['awareness-centcom-dvids','awareness-us-defense-releases'].map(getAwarenessSource);

// A transport stays in shadow. Only its reviewed, confirmed public projection
// can become visible. A clock jump or seven isolated successful polls cannot
// substitute for a week of observed coverage.
export function reviewChannel(source,status,polls,events,now) {
  const started=Date.parse(status?.observationStartedAt);
  const recent=polls.filter(p=>Date.parse(p.completedAt)>now-7*DAY && Date.parse(p.completedAt)<=now);
  const successes=recent.filter(p=>p.outcome==='ok'||p.outcome==='not-modified').length;
  const attempts=recent.length;
  const review={sourceId:source.sourceId,name:source.name,status:status?.status??'unknown',
    startedAt:status?.observationStartedAt??null,lastCheckAt:status?.lastAttemptAt??null,
    eligibleAt:Number.isFinite(started)?new Date(started+7*DAY).toISOString():null,
    attempts,successes,successRate:attempts?successes/attempts:null,admitted:false};
  if(status?.runtimeBlocked || status?.admissionState==='blocked')return {...review,reason:'blocked'};
  if(!Number.isFinite(started)||now-started<7*DAY)return {...review,reason:'observing'};
  const times=[now-7*DAY,...recent.map(p=>Date.parse(p.completedAt)).sort((a,b)=>a-b),now];
  if(times.some((t,i)=>i>0&&t-times[i-1]>4*source.minPollIntervalMs))
    return {...review,reason:'coverage-gap'};
  if(!attempts||successes*100<95*attempts||status.status!=='healthy'||status.stale)
    return {...review,reason:'quality'};
  if(!events.length||recent.some(p=>p.rejected>0)||!events.every(e=>validRelease(source,e,now)))
    return {...review,reason:'invalid-release'};
  return {...review,admitted:true,reason:'reviewed'};
}

function validRelease(source,event,now) {
  try {
    const url=new URL(event.canonicalUrl);
    const path=source.sourceId==='awareness-centcom-dvids'?'/news/':'/news/releases/';
    return !event.synthetic && !event.provenance?.synthetic && !['synthetic','fallback','seeded','demo'].includes(event.dataMode) &&
      event.source?.sourceId===source.sourceId && event.source.official===true &&
      event.source.name===source.name && event.provenance?.sourceUrl===source.url &&
      event.kind==='official_security_release' && event.title?.trim() &&
      url.protocol==='https:' && !url.username && !url.password && !url.port &&
      (source.rssItemAllowedHosts??[source.hostname]).includes(url.hostname) &&
      url.pathname.toLowerCase().startsWith(path) && !event.provenance?.stale &&
      Date.parse(event.publishedAt)<=Date.parse(event.observedAt) && Date.parse(event.observedAt)<=now;
  } catch {return false;}
}

export class RadarAwareness {
  constructor(manager,options,onChange) {
    this.manager=manager;
    this.options=options;
    this.onChange=onChange;
    this.persistence=new PipelinePersistence(manager);
    this.store=new AwarenessStore();
    this.reviews=[];
  }

  async init() {
    await this.persistence.hydrate({awarenessStore:this.store});
    this.service=new AwarenessService({...this.options,store:this.store,sources:officialChannels,mode:'shadow'});
    this.service.admission=this.manager.pressure;
    await this.persistence.flush();
    this.project();
  }

  observeRotation(feeds,since){
    if(!this.options.macroShadow||this.macroStartedAt)return;
    const health=this.manager.getStatus();
    this.confirmed=rotationProgress(feeds,health.worker?.rss?.catalogStatus,since);
    if(this.confirmed!==45||health.state!=='ready'||health.resourcePressure?.state!=='normal'||
       health.walCheckpoint?.backpressure||health.volumes?.SSD?.paused)return;
    this.store.registerSources(macroChannels);
    this.service.sources=[...officialChannels,...macroChannels];
    this.macroStartedAt=new Date().toISOString();
  }

  macroStatus(){
    if(!this.options.macroShadow)return null;
    return {mode:'shadow',rssConfirmed:this.confirmed??0,startedAt:this.macroStartedAt??null,
      ...(this.macroStartedAt?macroSummary(this.store):{})};
  }

  dueCount() {
    const due=new Set(this.service.eligibleSources().map(source=>source.sourceId));
    for(const id of this.service.sourceContinuations.keys())due.add(id);
    return due.size;
  }

  async collect(maxSources) {
    const result=await this.service.runCycle('scheduled-awareness',maxSources);
    await this.persistence.flush();
    this.project();
    return result;
  }

  project(now=Date.now()) {
    const visible=new AwarenessStore();
    const seen=new Set();
    const releases=[...this.store.events.values()].filter(e=>Date.parse(e.observedAt)>=now-7*DAY);
    this.reviews=officialChannels.map(source=>{
      const id=source.sourceId,status=this.store.sourceStatuses.get(id);
      const polls=this.store.getPollHistory(id);
      const events=releases.filter(e=>e.source?.sourceId===id);
      const review=reviewChannel(source,status,polls,events,now);
      if(review.admitted){
        visible.sourceStatuses.set(id,{...status,admissionState:'active'});
        visible.pollHistories.set(id,polls);
        for(const e of events){
          if(Date.parse(e.publishedAt)<now-7*DAY)continue;
          const link=canonicalizeArticleUrl(e.canonicalUrl);
          const title=e.title.toLowerCase().replace(/\s+/g,' ').trim()+'|'+e.publishedAt.slice(0,10);
          if(!link||seen.has(link)||seen.has(title))continue;
          seen.add(link);seen.add(title);
          // The two RSS adapters infer country centroids from mentions.
          // Preserve countries, never publish these as event locations.
          visible.events.set(e.eventId,{...e,location:null});
        }
      }
      return review;
    });
    visible.revision=this.store.revision;
    this.visible=visible;
    const signature=stableHash([this.reviews,[...visible.events.values()].map(e=>[e.eventId,e.revision])]);
    if(signature!==this.signature){
      this.signature=signature;
      this.onChange({mode:this.mode(),revision:visible.revision,review:signature});
    }
  }

  mode(){return this.visible.sourceStatuses.size?'visible':'shadow';}

  snapshot(filters) {
    return {...this.visible.getSnapshot({filters,mode:this.mode(),publicView:true}),review:this.reviews};
  }

  async stop() {
    await this.service?.stop();
    await this.persistence.flush();
  }
}
