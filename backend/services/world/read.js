import {intelligence} from './intelligence.js';
import {compareCountry} from './comparison.js';
import Database from 'better-sqlite3';
import {archiveTopic} from './topics.js';
import {historyRoot,library,readMonth} from './library.js';
import {createHash} from 'node:crypto';
import {parentPort,workerData} from 'node:worker_threads';
import {readMeta} from '../../storage/sqlRepositories.js';
import {permittedArticle,safeUrl,cleanText} from '../../utils/researchProjection.js';
import {classifyNews,headlineLanguage,radarMentions,NEWS_CLASSIFICATION_VERSION} from '../news/newsClassification.js';
import {assess,evidence,method,weights} from './indices.js';
import regions from './regions.json' with {type:'json'};
import {countryNumbers} from '../../utils/radarCountries.js';

const day=86400000;
const stamp=t=>new Date(t).toISOString().slice(0,10);
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const geography=new Map(Object.entries(regions).flatMap(([region,codes])=>codes.split(' ').map(c=>[c,region])));
const archiveLimit=5000;
function active(db,op,from,to,q){
  const articles=[],links=new Set();
  const records=db.prepare('SELECT payload_json FROM articles ORDER BY received_at DESC,article_id LIMIT ?');
  let count=0,available=0;
  const archive=op==='world.archive';
  for(const row of records.iterate(archiveLimit+1)){
    if(++count>archiveLimit)break;
    const raw=JSON.parse(row.payload_json),a=permittedArticle(raw);
    if(archive&&raw.url)links.add(safeUrl(raw.url));
    if(a.synthetic||!a.title||!a.url||a.publicationStatus==='withdrawn')continue;
    available++;
    const date=(a.publishedAt||a.receivedAt).slice(0,10);
    if(archive){
      if(date<from||date>to||q.episode||(q.kind&&q.kind!=='article'))continue;
    }else if(op!=='countries.instability')continue;
    const info=classifyNews({text:a.title,language:a.classification?.methodVersion===NEWS_CLASSIFICATION_VERSION?a.classification.language:null});
    const countries=radarMentions(a.title,a.countryMentions);
    const topic=archiveTopic(a.title,info.topicTags,countries);
    articles.push({id:a.id,kind:'article',date,title:a.title,
      url:a.url,artwork:a.artwork,excerpt:a.excerpt,source:a.publisher||a.sourceName||a.sourceId,revision:raw.revision,
      receivedAt:a.receivedAt,publishedAt:a.publishedAt,updatedAt:a.updatedAt,observedAt:raw.archiveChangedAt,
      countries,language:info.classification.language||a.classification?.language||null,topic,
      level:info.level,reason:info.classification.priorityReason,modality:info.classification.modality,
      usagePolicy:a.usagePolicy});
  }
  if(archive&&count>archiveLimit){
    for(const entry of db.prepare('SELECT canonical_url FROM articles WHERE canonical_url IS NOT NULL').iterate())
      links.add(safeUrl(entry.canonical_url));
  }
  return {articles,links,available,limited:count>archiveLimit};
}

function select(r,q){
  return (!q.country||r.countries.includes(q.country))&&(!q.region||r.countries.some(c=>geography.get(c)===q.region))
    &&(!q.language||r.language===q.language)&&(!q.topic||q.topic===r.topic||(q.topic==='focus'&&r.topic!=='other'))
    &&(!q.source||r.source?.toLowerCase().includes(q.source.toLowerCase()))
    &&(!q.q||r.title?.toLowerCase().includes(q.q.toLowerCase()))&&(!q.kind||q.kind===r.kind);
}
function historic(db,month,links,output,q){
  const clauses=['r.date>=?','r.date<=?'],args=[month+'-01',month+'-31'];
  for(const field of ['country','region','topic']){
    if(field==='topic'&&q.topic==='focus'){clauses.push("r.topic IN ('economy','geo')");continue;}
    if(q[field]){clauses.push('r.'+field+'=?');args.push(q[field]);}
  }
  if(q.from){clauses.push('r.date>=?');args.push(q.from);}
  if(q.to){clauses.push('r.date<=?');args.push(q.to);}
  if(q.kind==='candidate')clauses.push('eventCode IS NOT NULL');
  if(q.kind==='official'||q.kind==='press'){clauses.push('batch LIKE ?');args.push(q.kind+'/%');}
  if(q.kind==='headline')clauses.push("batch NOT LIKE 'official/%' AND batch NOT LIKE 'press/%'");
  if(q.kind==='headline'||q.language||q.q)clauses.push('title IS NOT NULL');
  if(q.episode){
    clauses.push('(batch LIKE ? OR batch LIKE ?)');
    args.push('official/'+q.episode+'/%','press/'+q.episode+'/%');
  }
  const query=db.prepare(`SELECT r.id,r.date,r.country,r.topic,r.source,r.title,r.url,
    r.eventCode,r.detectedAt,r.batch,b.receivedAt FROM records r JOIN batches b ON b.key=r.batch
    WHERE ${clauses.join(' AND ')}`);
  for(const r of query.iterate(...args)){
    const [feed,episode]=r.batch.split('/');
    const curated=feed==='official'||feed==='press';
    const regional=curated&&r.country==='EU';
    if(output.has(r.id)||(!regional&&!Object.hasOwn(countryNumbers,r.country)))continue;
    const url=safeUrl(r.url);
    if(!url||links.has(url))continue;
    const title=cleanText(r.title);
    if(q.q&&!title?.toLowerCase().includes(q.q.toLowerCase()))continue;
    if(q.source&&!r.source?.toLowerCase().includes(q.source.toLowerCase()))continue;
    const language=feed==='press'?'es':feed==='official'?'en':null;
    if(q.language&&(language||headlineLanguage(title||''))!==q.language)continue;
    output.set(r.id,{id:r.id,countries:regional?[]:[r.country],date:r.date,topic:r.topic,source:cleanText(r.source,160),
      kind:curated?feed:r.eventCode?'candidate':'headline',title,url,eventCode:r.eventCode,detectedAt:r.detectedAt,
      receivedAt:r.receivedAt,publishedAt:null,occurredAt:null,revision:1,usagePolicy:'headline-only-link-out',
      batch:r.batch,...(curated?{origin:feed,episode,publishedDate:r.date,
        language,detectedAt:null,locationBasis:regional?'regional':'editorial-context'}:
        {origin:'GDELT',locationBasis:r.eventCode?'action-geo':'most-mentioned'})});
  }
}

function archivePage(active,links,sources,coverage,q,revision){
  const [cut,atMonth,pos,extra]=(q.cursor||'').split('.');
  if(q.cursor&&(cut!==revision||extra!==undefined||!/^\d{4}-\d{2}$/.test(atMonth)||!/^\d{1,8}$/.test(pos)))return {error:'CURSOR_EXPIRED'};
  const limit=q.limit||30,items=[];
  const months=new Set([...sources.keys(),...active.map(item=>item.date.slice(0,7))]);
  let total=0,nextCursor=null;
  for(const month of [...months].sort().reverse()){
    if(atMonth&&month>atMonth)continue;
    const chunk=new Map(active.filter(r=>r.date.startsWith(month)).map(r=>[r.id,r]));
    if(q.kind!=='article'){
      for(const file of sources.get(month)?.files||[]){
        try{readMonth(file,month,(db,m)=>historic(db,m,links,chunk,q));}
        catch{return {error:'CURSOR_EXPIRED'};}
      }
    }
    const offset=month===atMonth?Number(pos):0;
    total+=chunk.size;
    if(items.length<limit&&chunk.size>offset){
      const page=[...chunk.values()].sort((a,b)=>b.date.localeCompare(a.date)||Number(!!b.publishedAt)-Number(!!a.publishedAt)||
        (b.publishedAt||'').localeCompare(a.publishedAt||'')||a.id.localeCompare(b.id)).slice(offset,offset+limit-items.length);
      if(offset+page.length<chunk.size)nextCursor=revision+'.'+month+'.'+(offset+page.length);
      for(const row of page){
        if(row.origin==='GDELT'){
          const info=row.title?classifyNews({text:row.title}):null;
          row.language=info?.classification.language??null;
          row.level=info?.level??'unknown';
        }
        items.push(row);
      }
    }
    else if(!nextCursor&&items.length===limit&&chunk.size)nextCursor=revision+'.'+month+'.0';
    // Deep archives are traversed month by month. Do not fetch years of
    // articles just to label a page with a result count.
    if(nextCursor&&sources.size>12)return {items,total:null,revision,nextCursor,coverage};
  }
  return {items,total:atMonth?null:total,revision,nextCursor,coverage};
}

function paginate(items,q,revision){
  const [cut,pos,extra]=(q.cursor||'').split('.');
  if(q.cursor&&(cut!==revision||extra!==undefined||!/^\d{1,7}$/.test(pos)))return {error:'CURSOR_EXPIRED'};
  const start=Number(pos||0),page=items.slice(start,start+(q.limit||30));
  const next=start+page.length;
  return {items:page,total:items.length,revision,nextCursor:next<items.length?revision+'.'+next:null};
}
export function readWorld(db,op,q={},root=null,now=Date.now(),cache=null){
  if(op==='countries.comparison')return compareCountry(db,q,root,now,cache);
  if(['intelligence.summary','countries.activity','signals.anomalies','signals.trends','alerts.classified','review.queue'].includes(op))
    return db.transaction(()=>intelligence(db,op,q,now,root))();
  const today=stamp(now),from=q.from||'',to=q.to||today;
  const {cursor,limit,...filters}=q;
  const snapshot=readMeta(db,'news.meta',{});
  const coverage={partial:true,months:[],missing:[],historyEnabled:!!root,selection:'GDELT · muestra por región, tema y fuente. Detección distinta de publicación. Prensa y documentos oficiales por fecha de publicación.'};
  const data=db.transaction(()=>active(db,op,from,to,q))();
  coverage.activeRecords=data.available;
  coverage.truncated=data.limited;
  if(op==='world.archive'||op==='coverage.status'){
    const items=data.articles.filter(r=>select(r,q));
    const sources=library(root,from,to,coverage,cache);
    coverage.records=coverage.months.reduce((sum,m)=>sum+m.records,0);
    if(op==='coverage.status')return {coverage,items:coverage.months};
    if(q.episode&&q.kind&&!['official','press'].includes(q.kind))return {items:[],total:0,coverage,nextCursor:null};
    // Changes outside the selected dates do not invalidate historical pages.
    const revision=digest([op,Object.entries(filters).sort(),coverage.months,coverage.missing,
      snapshot.rightsEpoch,items.map(r=>[r.id,r.revision,r.date,r.observedAt])]);
    return archivePage(items,data.links,sources,coverage,q,revision);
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
    const result=readWorld(db,op,input,hdd?historyRoot:null,Date.now(),workerData.catalog);
    if(before!==readMeta(db,'news.meta',{}).rightsEpoch)parentPort.postMessage({result:{error:'CURSOR_EXPIRED'}});
    else parentPort.postMessage({result,catalog:workerData.catalog});
  }finally{db.close();}
}
