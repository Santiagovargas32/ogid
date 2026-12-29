import {observeHour} from './hours.js';
import {compareWindows} from '../situations/coverage.js';
import {countryNumbers} from '../../utils/radarCountries.js';
import {readMeta,writeMeta} from '../../storage/sqlRepositories.js';
import {visibleSituation} from '../../storage/publicationAccess.js';
import {createHash} from 'node:crypto';

export const method='ogid-country-v1';
export const weights={
  geopolitical:{conflict:30,politics:20,unrest:15,sanctions:15,infrastructure:10,humanitarian:10},
  economic:{debt:25,banks:20,prices:20,employment:15,trade:10,energy:10}
};
const DAY=86400000;
const day=t=>new Date(t).toISOString().slice(0,10);
const prefix='world.coverage.';
// One row per UTC day. Store the cohort digest and the set of six-hour
// intervals actually observed per channel, not a reconstruction from news.
export function recordCoverage(db,statuses,now=Date.now()){
  const enabled=statuses.filter(s=>s.enabled&&s.sourceId);
  if(!enabled.length)return;
  const cohort=createHash('sha256').update(enabled.map(f=>f.sourceId).sort().join('|')).digest('hex');
  observeHour(db,enabled,cohort,now);
  const key=prefix+day(now);
  const old=readMeta(db,key,null);
  const row=old||{cohort,size:enabled.length,masks:{}};
  if(old&&old.cohort!==cohort)row.gap=true;
  const before=JSON.stringify(old);
  for(const feed of enabled){
    const checked=Date.parse(feed.lastSuccessfulCheckAt||feed.lastSuccessAt);
    if(!Number.isFinite(checked)||checked>now||day(checked)!==day(now))continue;
    row.masks[feed.sourceId]=(row.masks[feed.sourceId]||0)|(1<<Math.floor(checked%DAY/(DAY/4)));
  }
  if(!old)db.prepare("DELETE FROM runtime_meta WHERE key>=? AND key<?").run(prefix,prefix+day(now-60*DAY));
  if(before!==JSON.stringify(row))writeMeta(db,key,row);
}

export function evidence(db,end){
  const incidents=db.prepare(`SELECT r.payload_json FROM situation_entities e JOIN situation_revisions r
    ON r.entity_id=e.entity_id AND r.revision=e.revision WHERE e.kind='incident' AND r.occurred_at>? AND r.occurred_at<=? LIMIT 2001`)
    .all(new Date(end-60*DAY).toISOString(),new Date(end).toISOString());
  const refs=db.prepare(`SELECT v.payload_json FROM situation_incident_refs f JOIN situation_evidence v
    ON v.entity_id=f.incident_id AND v.source_sequence=f.source_sequence AND v.stream=f.stream AND v.source_id=f.source_id
    WHERE f.incident_id=? AND NOT EXISTS (SELECT 1 FROM situation_invalidations i WHERE i.stream=f.stream
      AND i.source_id=f.source_id AND i.source_sequence>f.source_sequence)`);
  const events=[];
  for(const {payload_json} of incidents){
    const r=JSON.parse(payload_json),a=r.impact;
    if(r.verification!=='reviewed-supported'||!a||!Object.hasOwn(countryNumbers,a.country))continue;
    const valid=refs.all(r.id).map(v=>visibleSituation(db,JSON.parse(v.payload_json)))
      .filter(v=>v.eligible&&!v.synthetic&&!v.stale&&v.modality==='reported'&&v.publicationStatus!=='withdrawn');
    const identified=valid.filter(v=>v.originChainId&&v.publisherId);
    const origins=new Set(identified.map(v=>v.originChainId));
    const publishers=new Set(identified.map(v=>v.publisherId));
    const authority=a.authority && valid.some(v=>v.officialSourceId===a.authority&&v.stream==='awareness');
    if(!authority&&(origins.size<2||publishers.size<2))continue;
    events.push({id:r.id,revision:r.revision,at:Date.parse(r.occurredAt),supported:true,
      country:a.country,factor:a.factor,gravity:a.gravity,transition:a.transition,
      evidence:valid.map(v=>({stream:v.stream,id:v.sourceId,revision:v.sourceRevision})),
      basis:authority?'reviewed-authority':'reviewed-distinct-origins'});
  }
  return {events,truncated:incidents.length>2000};
}

export function assess(country,end,windows,events){
  const currentEvents=events.filter(e=>e.country===country&&e.supported&&e.evidence?.length&&!e.withdrawn);
  function window(i){
    const stop=end-i*DAY, stamp=day(stop-1), row=windows[stamp];
    const coverage=row?.size?Object.values(row.masks).filter(mask=>mask===15).length/row.size:0;
    return {hours:24,end:stop,cohort:row?.cohort,coverage,gap:!!row?.gap,
      events:currentEvents.filter(e=>e.at>stop-DAY&&e.at<=stop)};
  }
  const now=window(0),history=Array.from({length:28},(_,i)=>window(i+1));
  const result=compareWindows(now,history);
  const factors={},scores={};
  for(const [index,parts] of Object.entries(weights)){
    let score=0,observed=false;
    for(const [factor,weight] of Object.entries(parts)){
      const matches=now.events.filter(e=>e.factor===factor);
      if(!matches.length)continue;
      observed=true;
      const points=matches.reduce((n,e)=>n+(e.transition==='resolution'?-1:1)*e.gravity,0);
      const contribution=weight*Math.max(0,Math.min(5,points))/5;
      factors[factor]={contribution,weight,events:matches.length};
      score+=contribution;
    }
    scores[index]=observed&&result.comparable>=14&&!now.gap&&now.coverage>=.8?score:null;
  }
  const combined=Object.values(scores).every(Number.isFinite)?Math.round((scores.geopolitical+scores.economic)*5)/10:null;
  const band=n=>n===null?null:n<=20?'low':n<=40?'moderate':n<=70?'elevated':'critical';
  const bands={geopolitical:band(scores.geopolitical),economic:band(scores.economic),combined:band(combined)};
  return {country,date:day(end-1),...scores,combined,bands,factors,events:now.events.length,direction:result.direction,
    comparable:result.comparable,coverage:now.coverage,reason:result.comparable<14?'insufficient-history':combined===null?'insufficient-evidence':null};
}
