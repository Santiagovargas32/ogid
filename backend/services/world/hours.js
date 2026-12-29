import {HOUR,DAY,counts,digest,stamp,version,publications} from './activity.js';
import {readMeta,writeMeta} from '../../storage/sqlRepositories.js';

const prefix='world.hour.';
const floor=now=>Math.floor(now/HOUR)*HOUR;
const key=time=>prefix+stamp(time).slice(0,13);
export function observeHour(db,enabled,cohort,now){
  const at=floor(now),old=readMeta(db,key(at),null);
  const row=old?{...old}:{at,cohort,expected:enabled.length,channels:[]};
  const channels=new Set(row.channels);
  if(cohort!==row.cohort)row.gap=true;
  for(const feed of enabled){
    const checked=Date.parse(feed.lastSuccessfulCheckAt||feed.lastSuccessAt);
    if(checked<=now&&checked>=at)channels.add(feed.sourceId);
  }
  row.channels=[...channels].sort();
  if(!old)db.prepare('DELETE FROM runtime_meta WHERE key>=? AND key<?').run(prefix,key(at-30*DAY));
  if(!old||old.channels.length!==channels.size||row.gap!==old.gap)writeMeta(db,key(at),row);
}
export function readHours(db,now){
  return db.prepare('SELECT value_json FROM runtime_meta WHERE key>=? AND key<=? ORDER BY key')
    .all(key(now-30*DAY),key(now)).map(row=>JSON.parse(row.value_json));
}
const epoch=db=>readMeta(db,'news.meta',{}).rightsEpoch??0;
// Only aggregate hours that had a measured acquisition. Revisions and
// changes of publication time invalidate both the old and new hours.
export function planHours(db,now){
  const hours=readHours(db,now),rights=epoch(db),inputs=new Map(),updates=[];
  if(!hours.length)return {updates,rights};
  for(const {article_id,revision,published_at} of db.prepare('SELECT article_id,revision,published_at FROM articles WHERE published_at>=? AND published_at<? ORDER BY published_at,article_id').iterate(stamp(hours[0].at),stamp(now))){
    const at=floor(Date.parse(published_at));
    if(!inputs.has(at))inputs.set(at,[]);
    inputs.get(at).push([article_id,revision,published_at]);
  }
  for(const h of hours){
    const hash=digest([version,rights,inputs.get(h.at)]);
    if(h.hash===hash)continue;
    const values=counts(publications(db,h.at,Math.min(h.at+HOUR,now)));
    updates.push({at:h.at,values,hash,rights,asOf:now});
    if(updates.length===24)break;
  }
  return {updates,rights};
}
export function saveHours(db,{updates,rights}){
  return db.transaction(()=>{
    if(rights!==epoch(db))return {confirmed:false};
    for(const entry of updates){
      const k=key(entry.at),row=readMeta(db,k,null);
      if(row&&row.at===entry.at&&(!row.asOf||row.asOf<=entry.asOf))writeMeta(db,k,{...row,...entry});
    }
    return {confirmed:true};
  }).immediate();
}
export const covered=h=>!!(h?.expected&&h.channels.length/h.expected>=.8&&!h.gap);
export function validHours(db,now){
  const rights=epoch(db);
  return readHours(db,now).filter(h=>h.rights===rights&&h.values);
}
export function baseline(value,history){
  if(history.length<24)return null;
  const sorted=history.slice().sort((a,b)=>a-b),n=sorted.length;
  const mean=sorted.reduce((a,b)=>a+b,0)/n;
  const median=(sorted[Math.floor((n-1)/2)]+sorted[Math.floor(n/2)])/2;
  const deviation=Math.sqrt(sorted.reduce((sum,v)=>sum+(v-mean)**2,0)/(n-1));
  const z=deviation?(value-mean)/deviation:null;
  return {mean,median,deviation,z,samples:n,anomaly:z===null?value>=mean+2:z>=1.2};
}
export function signals(hours,now,days=7,country){
  const end=floor(now),current=hours.find(h=>h.at===end-HOUR);
  const prior=hours.filter(h=>covered(h)&&h.at<end-HOUR&&h.at>=end-HOUR-days*DAY&&h.cohort===current?.cohort);
  const ready=covered(current)&&prior.length>=24;
  const items=[];
  if(ready)for(const [code,row] of Object.entries(current.values)){
    if(code==='ALL'||country&&country!==code)continue;
    for(const [category,value] of Object.entries({total:row.total,...row.categories})){
      const sample=prior.map(h=>{
        const group=h.values[code];
        return (category==='total'?group?.total:group?.categories[category])||0;
      });
      const test=baseline(value,sample);
      if(test.anomaly)items.push({country:code,category,value,...test});
    }
  }
  items.sort((a,b)=>b.value-a.value||a.country.localeCompare(b.country));
  return {items,ready,samples:prior.length,minimum:24,days,at:stamp(end-HOUR),observed:hours.length,
    coverage:current?.expected?current.channels.length/current.expected:null};
}
export function comparableHours(hours,now,n){
  const end=floor(now),range=hours.filter(h=>h.at>=end-2*n*HOUR&&h.at<now);
  return range.length===2*n+Number(end<now)&&range.every(h=>covered(h)&&h.cohort===range[0].cohort);
}
