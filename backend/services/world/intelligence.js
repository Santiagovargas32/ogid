import {HOUR,DAY,counts,digest,stamp,version,publications,trends} from './activity.js';
import {validHours,signals,comparableHours,covered} from './hours.js';
import {assess,evidence,method,weights} from './indices.js';
import {countryNumbers} from '../../utils/radarCountries.js';
import {readMeta} from '../../storage/sqlRepositories.js';
import {visibleSituation,inaccessible} from '../../storage/publicationAccess.js';
import {cleanText,safeUrl} from '../../utils/researchProjection.js';
import {localDays} from './rollup.js';

export function page(items,query,revision,limit=30){
  const [cut,pos,extra]=(query.cursor||'').split('.');
  if(query.cursor&&(cut!==revision||extra!==undefined||!/^\d{1,7}$/.test(pos)))return {error:'CURSOR_EXPIRED'};
  // The live dashboard keeps its page number across revisions. Export
  // clients still use a cursor pinned to the original evidence revision.
  const size=query.limit||limit;
  const start=query.page?(query.page-1)*size:Number(pos||0);
  const slice=items.slice(start,start+size),next=start+slice.length;
  return {items:slice,total:items.length,revision,nextCursor:next<items.length?revision+'.'+next:null};
}
export function reviewQueue(db,q){
  const refs=db.prepare('SELECT v.payload_json FROM situation_evidence v WHERE v.entity_id=? AND NOT EXISTS (SELECT 1 FROM situation_invalidations i WHERE i.stream=v.stream AND i.source_id=v.source_id AND i.source_sequence>v.source_sequence) AND NOT EXISTS (SELECT 1 FROM situation_incident_refs f WHERE f.stream=v.stream AND f.source_id=v.source_id AND f.source_sequence=v.source_sequence) ORDER BY v.sequence DESC LIMIT 101');
  const latest=db.prepare("SELECT r.payload_json FROM situation_entities e JOIN situation_revisions r ON e.entity_id=r.entity_id AND e.revision=r.revision WHERE e.kind='situation' ORDER BY r.rowid DESC LIMIT 1001").all();
  const items=[];
  for(const entry of latest.slice(0,1000)){
    const row=visibleSituation(db,JSON.parse(entry.payload_json));
    if(!row.title||row.historical||!['needs-review','unverified'].includes(row.verification))continue;
    const valid=new Map();
    for(const ref of refs.all(row.id)){
      const v=visibleSituation(db,JSON.parse(ref.payload_json));
      if(!v.eligible||v.synthetic||v.stale||v.publicationStatus==='withdrawn'||
          v.stream==='news'&&inaccessible(db,v.sourceId,v.textScope))continue;
      const key=v.stream+'/'+v.sourceId;
      if(!valid.has(key))valid.set(key,v);
    }
    const members=[...valid.values()];
    if(!members.length)continue;
    const publishers=new Set(members.map(v=>v.publisherId).filter(Boolean)).size;
    const origins=new Set(members.map(v=>v.originChainId).filter(Boolean)).size;
    const contradiction=members.some(v=>v.modality==='negated'||v.editorial?.stage==='denied');
    const correction=row.editorialChange==='correction'||row.verification==='needs-review';
    const priority=['critical','elevated'].includes(row.severity);
    const authority=members.some(v=>v.stream==='awareness'&&v.officialSourceId);
    if(!priority&&!contradiction&&!correction&&!authority&&publishers<2)continue;
    if(!members.some(v=>v.modality==='reported')&&!correction&&!contradiction)continue;
    items.push({id:row.id,revision:row.revision,group:row.candidateGroupId,context:row.editorial?.contextKey,
      headline:cleanText(members[0].title,500),publishers,origins,authority,contradiction,correction,priority,
      independent:publishers>=2&&origins>=2,partial:members.length>10,
      sources:members.slice(0,10).map(v=>({stream:v.stream,sourceId:v.sourceId,sourceRevision:v.sourceRevision,
        publisher:v.publisherId||v.officialSourceId,origin:v.originChainId,modality:v.modality,
        url:safeUrl(v.sourceUrl||v.url),publishedAt:v.publishedAt}))});
  }
  items.sort((a,b)=>Number(b.correction||b.contradiction)-Number(a.correction||a.contradiction)||
    Number(b.priority)-Number(a.priority)||b.origins-a.origins);
  return {...page(items,q,digest(items),10),partial:latest.length>1000,reviewed:false};
}
function evolution(rows,now,n,hours){
  const daily=n>24,unit=daily?DAY:HOUR;
  const start=now-n*HOUR,buckets=new Map();
  for(let t=Math.floor(start/unit)*unit;t<now;t+=unit){
    buckets.set(t,{at:stamp(t),total:0,priority:0,measured:0,partial:t<start||t+unit>now});
  }
  for(const a of rows){
    const row=buckets.get(Math.floor(Date.parse(a.publishedAt)/unit)*unit);
    if(row){row.total++;row.priority+=Number(a.priority);}
  }
  for(const h of hours){
    const row=buckets.get(Math.floor(h.at/unit)*unit);
    if(row&&covered(h))row.measured++;
  }
  return [...buckets.values()].map(row=>({...row,missing:!row.total&&!row.measured,complete:!row.partial&&row.measured===unit/HOUR}));
}

export function intelligence(db,op,q,now,root){
  if(op==='review.queue')return reviewQueue(db,q);
  const end=Math.floor(now/DAY)*DAY,hours=validHours(db,now);
  const signal=signals(hours,now,Number(q.baseline||7),q.country);
  const {items:anomalies,...reference}=signal;
  const {cursor,limit,page:livePage,...filters}=q;
  if(op==='signals.anomalies')return {...page(anomalies,q,digest([version,filters,signal])),reference,version};
  const n=Number(q.hours||24),start=now-n*HOUR;
  const comparable=comparableHours(hours,now,n);
  const all=publications(db,comparable?start-n*HOUR:start,now);
  const selected=q.country?all.filter(a=>a.countries.includes(q.country)):all;
  const rows=selected.filter(a=>Date.parse(a.publishedAt)>=start);
  const before=selected.slice(rows.length);
  const windows=Object.fromEntries(db.prepare("SELECT key,value_json FROM runtime_meta WHERE key GLOB 'world.coverage.*'").all()
    .map(r=>[r.key.slice(-10),JSON.parse(r.value_json)]));
  const {events,truncated}=evidence(db,now);
  if(truncated)for(const w of Object.values(windows))w.gap=true;
  const supported=new Set(events.flatMap(e=>e.evidence.filter(v=>v.stream==='news').map(v=>v.id+'/'+v.revision)));
  for(const a of rows)if(supported.has(a.id+'/'+a.revision))a.evidence='reviewed';
  const alerts=rows.filter(a=>a.priority);
  const coverage={from:stamp(start),to:stamp(now),hours:n,comparable,verifiedThrough:stamp(end-1).slice(0,10),
    observedDays:Object.keys(windows).length,truncated,reference};
  const revision=digest([version,op,Object.entries(filters).sort(),all.map(a=>[a.id,a.revision,a.evidence]),windows,events,reference]);
  if(op==='alerts.classified'){
    const filtered=rows.filter(a=>(q.scope==='all'||a.priority)&&(!q.category||a.category===q.category)&&
      (!q.level||a.level===q.level)&&(!q.evidence||q.evidence===a.evidence));
    return {...page(filtered,q,revision),coverage,version};
  }
  const terms=trends(rows,before,comparable);
  if(op==='signals.trends')return {...page(terms,q,revision),coverage,version};
  const current=counts(rows),previous=counts(before),editors=new Map();
  for(const a of rows)if(a.publisherId)for(const c of ['ALL',...a.countries]){
    if(!editors.has(c))editors.set(c,new Set());
    editors.get(c).add(a.publisherId);
  }
  const activity=code=>{
    const total=current[code]?.total||0;
    return {total,publishers:editors.get(code)?.size||0,priority:current[code]?.priority||0,
      delta:comparable?total-(previous[code]?.total||0):null};
  };
  const ranking=(q.country?[q.country]:Object.keys(countryNumbers)).map(code=>({
    ...activity(code),...assess(code,end,windows,events)
  }));
  const sort=q.sort||'total';
  ranking.sort((a,b)=>(b[sort]??-Infinity)-(a[sort]??-Infinity)||b.total-a.total||
    b.publishers-a.publishers||b.priority-a.priority||a.country.localeCompare(b.country));
  const result={...page(ranking,q,revision,10),coverage,version,method,weights};
  if(op==='countries.activity')return result;
  const summary={...activity('ALL'),countries:ranking.filter(a=>a.total).length,
    scored:ranking.filter(a=>a.combined!==null).length,anomalies:signal.ready?anomalies.length:null};
  const lead=ranking.filter(a=>a.total).sort((a,b)=>b.total-a.total||a.country.localeCompare(b.country));
  const brief=[];
  if(lead.length)brief.push({kind:'lead',country:lead[0].country,value:lead[0].total,publishers:lead[0].publishers});
  const rise=lead.filter(a=>a.delta>0).sort((a,b)=>b.delta-a.delta)[0];
  if(rise)brief.push({kind:'rise',country:rise.country,value:rise.delta});
  if(alerts.length)brief.push({kind:'priority',value:alerts.length,id:alerts[0].id});
  if(anomalies.length)brief.push({kind:'signal',...anomalies[0]});
  const recent=events.filter(e=>e.at<=end&&e.at>end-DAY&&(!q.country||e.country===q.country));
  if(recent.length)brief.push({kind:'verified',value:recent.length,country:recent[0].country});
  const series=evolution(rows,now,n,hours);
  if(comparable){
    const comparison=evolution(before,start,n,hours);
    series.forEach((point,i)=>{point.previous=comparison[i]?.total??null;});
  }
  return {...result,summary,brief,categories:current.ALL?.categories||{},terms:terms.slice(0,8),
    series,anomalies:anomalies.slice(0,8),support:rows.slice(0,6),
    alerts:alerts.slice(0,20),alertsPartial:alerts.length>20,
    ...(q.country?{incidents:recent.slice(0,15),verified:Array.from({length:28},(_,i)=>assess(q.country,end-(27-i)*DAY,windows,events)),
      daily:localDays(root,q.country,now,readMeta(db,'news.meta',{}).rightsEpoch??0,Number(q.days||90))}:{})};
}
