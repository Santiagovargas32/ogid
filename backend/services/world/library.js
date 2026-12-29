import Database from 'better-sqlite3';
import {lstatSync,realpathSync,statSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

export const historyRoot='/srv/bitcoin/ogid/radar/historico';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const monthPattern=/^[1-9][0-9]{3}-(?:0[1-9]|1[012])$/;

// Never accept a path from HTTP/MCP. Discover each request so a newly
// installed segment is visible without restarting the radar.
function discover(root,summary){
  const paths=[];
  try{
    const dev=lstatSync(root).dev;
    if(realpathSync(root)!==root||(root===historyRoot&&(statSync('/srv/bitcoin').dev!==dev||dev===statSync('/').dev)))throw Error();
    function walk(dir){
      for(const entry of readdirSync(dir,{withFileTypes:true})){
        const path=join(dir,entry.name);
        try{
          if(entry.isSymbolicLink()||lstatSync(path).dev!==dev)throw Error();
          if(entry.isDirectory())walk(path);
          else if(entry.isFile()&&/\.(?:db|sqlite3?)$/i.test(entry.name))paths.push({path,dev});
        }catch{summary.skipped++;}
      }
    }
    walk(root);
  }catch{summary.historyEnabled=false;}
  return paths.sort((a,b)=>a.path.localeCompare(b.path));
}

function open(segment,fn,cache){
  const {path,dev}=segment;
  const file=lstatSync(path);
  if(!file.isFile()||file.nlink!==1||file.dev!==dev||realpathSync(path)!==path)throw Error();
  const version=[file.ino,file.size,file.mtimeMs].join(':');
  if(segment.version&&segment.version!==version)throw Error('segment changed');
  segment.version=version;
  // Cache only calendar counts and source fingerprints. A new inode,
  // write, WAL or rollback journal always requires a fresh inspection.
  const key=hash([path,version,file.ctimeMs]);
  const stable=cache&&!['-wal','-journal'].some(ext=>lstatSync(path+ext,{throwIfNoEntry:false}));
  if(stable&&cache.has(key))return cache.get(key);
  const db=new Database(path,{readonly:true,fileMustExist:true,timeout:250});
  try{
    db.pragma('trusted_schema=OFF');
    db.pragma('query_only=ON');
    db.pragma('temp_store=MEMORY');
    if(db.pragma('user_version',{simple:true})!==1)throw Error();
    const result=db.transaction(fn)(db);
    if(stable){
      if(cache.size>=256)cache.delete(cache.keys().next().value);
      cache.set(key,result);
    }
    return result;
  }finally{db.close();}
}

export function library(root,from,to,summary,cache){
  const sources=new Map(),years=new Set(),seen=new Set();
  Object.assign(summary,{databases:0,skipped:0,duplicates:0,availableYears:[]});
  if(!root)return sources;
  for(const segment of discover(root,summary)){
    try{
      const meta=open(segment,db=>{
        const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('records','batches')").all();
        if(tables.length!==2)throw Error();
        db.prepare('SELECT id,date,country,region,topic,title,url,source,eventCode,detectedAt,batch FROM records LIMIT 0');
        const batches=db.prepare('SELECT key,digest,receivedAt FROM batches ORDER BY key').all();
        const days=db.prepare(`SELECT date,region,batch,count(*) AS records,count(title) AS headlines
          FROM records GROUP BY date,region,batch ORDER BY date,region,batch`).all();
        if(!batches.length||!days.length||days.some(row=>!monthPattern.test(row.date?.slice(0,7))||
          new Date(row.date).toISOString().slice(0,10)!==row.date))throw Error();
        const span=db.prepare('SELECT min(id) AS first,max(id) AS last FROM records').get();
        return {days,revision:hash([batches.map(b=>[b.key,b.digest]),days,span]),
          keys:new Map(batches.map(b=>[b.key,b.digest]))};
      },cache);
      if(seen.has(meta.revision)){summary.duplicates++;continue;}
      seen.add(meta.revision);
      summary.databases++;

      for(const row of meta.days){
        const key=row.date.slice(0,7);
        years.add(key.slice(0,4));
        if(key<from.slice(0,7)||key>to.slice(0,7))continue;
        if(!sources.has(key))sources.set(key,{files:new Set(),days:new Set(),regions:new Set(),records:0,headlines:0,batches:new Map()});
        const month=sources.get(key);
        month.files.add(segment);
        month.batches.set(row.batch,meta.keys.get(row.batch));
        month.days.add(row.date);month.regions.add(row.region);
        month.records+=row.records;month.headlines+=row.headlines;
      }
    }catch{summary.skipped++;}
  }
  summary.availableYears=[...years].sort().reverse();
  for(const key of [...sources.keys()].sort().reverse()){
    const m=sources.get(key);
    summary.months.push({month:key,records:m.records,headlines:m.headlines,days:m.days.size,
      regions:m.regions.size,batches:m.batches.size,databases:m.files.size,revision:hash([...m.batches].sort())});
  }
  // Holes between actual partitions or explicit query boundaries are visible.
  const oldest=summary.months.at(-1)?.month,newest=summary.months[0]?.month;
  if(oldest||(from&&to)){
    const first=from?from.slice(0,7):oldest,last=to?.slice(0,7)||newest;
    for(let k=first;k<=last;){
      if(!sources.has(k)){
        if(summary.missing.length>=240){summary.truncated=true;break;}
        summary.missing.push(k);
      }
      k=k.endsWith('-12')?(Number(k.slice(0,4))+1)+'-01':k.slice(0,5)+String(Number(k.slice(-2))+1).padStart(2,'0');
      if(!monthPattern.test(k))break;
    }
  }
  return sources;
}

// Each query holds at most one HDD database open. Do not retain archived
// text in the process after the worker completes.
export function readMonth(segment,month,visit){
  return open(segment,db=>visit(db,month));
}
