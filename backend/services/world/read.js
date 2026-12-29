import Database from 'better-sqlite3';
import {lstatSync,realpathSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {parentPort,workerData} from 'node:worker_threads';
import {readMeta} from '../../storage/sqlRepositories.js';
import {permittedArticle,safeUrl,cleanText} from '../../utils/researchProjection.js';
import {classifyNews,radarMentions,NEWS_CLASSIFICATION_VERSION} from '../news/newsClassification.js';
import {assess,evidence,method,weights} from './indices.js';
import regions from './regions.json' with {type:'json'};
import {countryNumbers} from '../../utils/radarCountries.js';

const day=86400000;
const stamp=t=>new Date(t).toISOString().slice(0,10);
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const geography=new Map(Object.entries(regions).flatMap(([region,codes])=>codes.split(' ').map(c=>[c,region])));
const historyRoot='/srv/bitcoin/ogid/radar/historico/2026';
const archiveLimit=5000;
function active(db){
  const articles=[],links=new Set();
  const records=db.prepare('SELECT payload_json FROM articles ORDER BY received_at DESC,article_id LIMIT ?');
  let count=0;
  for(const row of records.iterate(archiveLimit+1)){
    if(++count>archiveLimit)break;
    const raw=JSON.parse(row.payload_json),a=permittedArticle(raw);
    if(raw.url)links.add(safeUrl(raw.url));
    if(a.synthetic||!a.title||!a.url||a.publicationStatus==='withdrawn')continue;
    const info=classifyNews({text:a.title,language:a.classification?.methodVersion===NEWS_CLASSIFICATION_VERSION?a.classification.language:null});
    const topic=info.topicTags.some(t=>['economics','macro','banking','trade','debt','monetary_policy','energy'].includes(t))?'economy':
      info.topicTags.some(t=>['conflict','government','diplomacy','sanctions','security','elections','civil_unrest','humanitarian','shipping'].includes(t))?'geo':'other';
    articles.push({id:a.id,kind:'article',date:(a.publishedAt||a.receivedAt).slice(0,10),title:a.title,
      url:a.url,artwork:a.artwork,excerpt:a.excerpt,source:a.publisher||a.sourceName||a.sourceId,revision:raw.revision,
      receivedAt:a.receivedAt,publishedAt:a.publishedAt,updatedAt:a.updatedAt,observedAt:raw.archiveChangedAt,
      countries:radarMentions(a.title,a.countryMentions),language:info.classification.language||a.classification?.language||null,topic,
      level:info.level,reason:info.classification.priorityReason,modality:info.classification.modality,
      usagePolicy:a.usagePolicy});
  }
  if(count>archiveLimit){
    for(const entry of db.prepare('SELECT canonical_url FROM articles WHERE canonical_url IS NOT NULL').iterate())
      links.add(safeUrl(entry.canonical_url));
  }
  return {articles,links,limited:count>archiveLimit};
}

function history(root,from,to,summary,visit){
  if(!root)return;
  for(let month=12;month>0;month--){
    const key='2026-'+String(month).padStart(2,'0');
    if(key<from.slice(0,7)||key>to.slice(0,7))continue;
    let db;
    try{
      const path=join(root,key+'.sqlite'),file=lstatSync(path);
      if(!file.isFile()||realpathSync(path)!==path||file.nlink!==1||
          (root===historyRoot&&(statSync('/srv/bitcoin').dev!==file.dev||file.dev===statSync('/').dev)))throw Error();
      db=new Database(path,{readonly:true,fileMustExist:true,timeout:250});
      db.pragma('trusted_schema=OFF');
      db.pragma('temp_store=MEMORY');
      if(db.pragma('user_version',{simple:true})!==1)throw Error();
      const cut=db.transaction(()=>{
        const batches=db.prepare('SELECT key,digest FROM batches ORDER BY key').all();
        const stats=db.prepare('SELECT count(*) AS records,count(DISTINCT date) AS days,count(title) AS headlines,count(DISTINCT region) AS regions FROM records').get();
        visit(db);
        return {month:key,...stats,batches:batches.length,revision:digest(batches)};
      })();
      summary.months.push(cut);
    }catch{summary.missing.push(key);}
    finally{db?.close();}
  }
}
function select(r,q){
  return (!q.country||r.countries.includes(q.country))&&(!q.region||r.countries.some(c=>geography.get(c)===q.region))
    &&(!q.language||r.language===q.language)&&(!q.topic||q.topic===r.topic)
    &&(!q.source||r.source?.toLowerCase().includes(q.source.toLowerCase()))
    &&(!q.q||r.title?.toLowerCase().includes(q.q.toLowerCase()))&&(!q.kind||q.kind===r.kind);
}
function historic(db,from,to,links,items,q,coverage){
  const query=db.prepare(`SELECT r.*,b.receivedAt FROM records r JOIN batches b ON b.key=r.batch
    WHERE date>=? AND date<=? AND (? IS NULL OR country=?) AND (? IS NULL OR region=?)
    AND (? IS NULL OR topic=?) ORDER BY date DESC,id LIMIT 20001`);
  let n=0;
  for(const r of query.iterate(from,to,q.country??null,q.country??null,q.region??null,q.region??null,q.topic??null,q.topic??null)){
    if(++n>20000){coverage.truncated=true;break;}
    const url=safeUrl(r.url);
    if(!url||links.has(url))continue;
    const info=r.title?classifyNews({text:r.title}):null;
    const row={id:r.id,countries:[r.country],date:r.date,topic:r.topic,source:r.source,
      kind:r.eventCode?'candidate':'headline',title:cleanText(r.title),url,language:info?.classification.language??null,
      level:info?.level??'unknown',eventCode:r.eventCode,detectedAt:r.detectedAt,receivedAt:r.receivedAt,
      publishedAt:null,occurredAt:null,revision:1,usagePolicy:'headline-only-link-out',
      origin:'GDELT',batch:r.batch,locationBasis:r.eventCode?'action-geo':'most-mentioned'};
    if(select(row,q))items.push(row);
  }
}
function paginate(items,q,revision){
  const [cut,pos,extra]=(q.cursor||'').split('.');
  if(q.cursor&&(cut!==revision||extra!==undefined||!/^\d{1,7}$/.test(pos)))return {error:'CURSOR_EXPIRED'};
  const start=Number(pos||0),page=items.slice(start,start+(q.limit||30));
  const next=start+page.length;
  return {items:page,total:items.length,revision,nextCursor:next<items.length?revision+'.'+next:null};
}
export function readWorld(db,op,q={},root=null,now=Date.now()){
  const today=stamp(now),from=q.from||'2026-01-01',to=q.to||today;
  const {cursor,limit,...filters}=q;
  const snapshot=readMeta(db,'news.meta',{});
  const coverage={partial:true,months:[],missing:[],historyEnabled:!!root,selection:'GDELT · muestra por región, tema y fuente. Detección distinta de publicación.'};
  const data=db.transaction(()=>active(db))();
  coverage.activeRecords=data.articles.length;
  coverage.truncated=data.limited;
  if(op==='world.archive'||op==='coverage.status'){
    const items=data.articles.filter(r=>r.date>=from&&r.date<=to&&select(r,q));
    history(root,from,to,coverage,h=>{
      if(op==='world.archive'&&q.kind!=='article')historic(h,from,to,data.links,items,q,coverage);
    });
    if(op==='coverage.status')return {coverage,items:coverage.months};
    items.sort((a,b)=>b.date.localeCompare(a.date)||Number(!!b.publishedAt)-Number(!!a.publishedAt)||
      (b.publishedAt||'').localeCompare(a.publishedAt||'')||a.id.localeCompare(b.id));
    const revision=digest([op,filters,coverage,snapshot.revision,snapshot.rightsEpoch,items.map(r=>r.id)]);
    return {...paginate(items,q,revision),coverage};
  }
  const end=Math.min(Date.parse(today),Date.parse(to)+day);
  const windows=Object.fromEntries(db.prepare("SELECT key,value_json FROM runtime_meta WHERE key GLOB 'world.coverage.*'").all()
    .map(r=>[r.key.slice(-10),JSON.parse(r.value_json)]));
  const {events,truncated}=evidence(db,end);
  if(truncated){coverage.truncated=true;for(const row of Object.values(windows))row.gap=true;}
  const attention=new Map();
  for(const a of data.articles)if(Date.parse(a.receivedAt)>=now-day)
    for(const c of a.countries)attention.set(c,(attention.get(c)||0)+1);
  const countries=Object.keys(countryNumbers).filter(c=>(!q.country||c===q.country)&&(!q.region||geography.get(c)===q.region));
  let items;
  if(op==='countries.evidence')items=events.filter(e=>countries.includes(e.country)&&e.at>end-day);
  else if(op==='countries.history')items=Array.from({length:28},(_,i)=>assess(q.country||'ES',end-i*day,windows,events));
  else {
    items=countries.map(country=>({...assess(country,end,windows,events),mentions24h:attention.get(country)||0}));
    items.sort((a,b)=>(b.combined??-1)-(a.combined??-1)||b.mentions24h-a.mentions24h||a.country.localeCompare(b.country));
    items.forEach((v,i)=>{v.rank=v.combined===null?null:i+1;});
  }
  const revision=digest([op,filters,items]);
  return {...paginate(items,q,revision),coverage,method,weights,asOf:stamp(end-1),
    explanation:'Día UTC cerrado. Peso × gravedad neta de 0 a 5 / 5. Media 50/50. Requiere revisión, fuentes independientes o autoridad, 80 % de canales y 14 días comparables de 28. Menciones actuales sin peso.'};
}

if(parentPort&&workerData?.world){
  const {path,op,input,hdd}=workerData;
  const db=new Database(path,{readonly:true,fileMustExist:true,timeout:250});
  try{
    db.pragma('temp_store=MEMORY');
    const before=readMeta(db,'news.meta',{}).rightsEpoch;
    const result=readWorld(db,op,input,hdd?historyRoot:null);
    if(before!==readMeta(db,'news.meta',{}).rightsEpoch)parentPort.postMessage({error:'CURSOR_EXPIRED'});
    else parentPort.postMessage(result);
  }finally{db.close();}
}
