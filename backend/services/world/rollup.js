import {Worker,parentPort,workerData} from 'node:worker_threads';
import Database from 'better-sqlite3';
import {lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {historyRoot} from './library.js';
import {covered,planHours,validHours} from './hours.js';
import {DAY,HOUR,stamp,version} from './activity.js';
import {readMeta} from '../../storage/sqlRepositories.js';

function directory(root,create){
  if(!root||realpathSync(root)!==root)throw Error();
  const base=dirname(root),dev=lstatSync(root).dev;
  if(lstatSync(base).dev!==dev||(root===historyRoot&&(dev===lstatSync('/').dev||dev!==lstatSync('/srv/bitcoin').dev)))throw Error();
  const dir=join(base,'series');
  if(create)mkdirSync(dir,{recursive:true,mode:0o700});
  const stat=lstatSync(dir);
  if(!stat.isDirectory()||realpathSync(dir)!==dir||stat.dev!==dev||(stat.mode&0o077))throw Error();
  return dir;
}
// No article text or article IDs on the daily volume. Partial days keep
// their denominator and are never treated as full observations.
export function archiveDays(root,hours,now){
  const days=new Map();
  for(const h of hours){
    const date=stamp(h.at).slice(0,10);
    if(date>=stamp(now).slice(0,10))continue;
    if(!days.has(date))days.set(date,{date,version,rights:h.rights,observed:0,covered:0,values:{}});
    const day=days.get(date);
    day.observed++;day.covered+=Number(covered(h));
    for(const [country,group] of Object.entries(h.values)){
      const target=day.values[country]??={total:0,priority:0,categories:{}};
      target.total+=group.total;target.priority+=group.priority;
      for(const [k,n] of Object.entries(group.categories))target.categories[k]=(target.categories[k]||0)+n;
    }
  }
  if(!days.size)return;
  const dir=directory(root,true);
  for(const day of days.values()){
    const file=join(dir,day.date+'.json'),data=JSON.stringify(day);
    const stat=lstatSync(file,{throwIfNoEntry:false});
    if(stat){
      if(!stat.isFile()||stat.size>512000||stat.nlink!==1)throw Error();
      const old=readFileSync(file,'utf8');
      if(old===data||JSON.parse(old).observed>day.observed)continue;
    }
    const tmp=file+'.'+process.pid+'.tmp';
    writeFileSync(tmp,data,{flag:'wx',mode:0o600});
    renameSync(tmp,file);
  }
}
export function localDays(root,country,now,rights,days){
  let dir;
  try{dir=directory(root,false);}catch{return [];}
  const result=[];
  for(let i=days;i>0;i--){
    const date=stamp(now-i*DAY).slice(0,10),file=join(dir,date+'.json');
    try{
      const stat=lstatSync(file,{throwIfNoEntry:false});
      if(!stat?.isFile()||stat.size>512000||stat.nlink!==1)continue;
      const d=JSON.parse(readFileSync(file,'utf8'));
      if(d.date!==date||d.version!==version||d.rights!==rights)continue;
      const total=d.values[country]?.total||0,priority=d.values[country]?.priority||0;
      if([total,priority,d.observed,d.covered].every(n=>Number.isSafeInteger(n)&&n>=0))
        result.push({date,total,priority,observed:d.observed,covered:d.covered});
    }catch{ /* missing or incompatible day */ }
  }
  return result;
}
export class HourlySeries{
  constructor(manager,history){this.manager=manager;this.history=history;}
  schedule(now=Date.now()){
    const status=this.manager.getStatus(),disk=status.volumes?.HDD;
    if(this.closed||this.pending||this.next>now||status.resourcePressure?.state!=='normal'||status.walCheckpoint?.backpressure)return;
    const archive=!!(this.history&&disk?.valid&&!disk.paused&&!disk.quotaPaused&&!disk.simulated);
    this.next=now+HOUR/6;
    this.pending=this.run(now,archive).catch(()=>{this.next=now+60000;this.state='deferred';})
      .finally(()=>{this.pending=null;});
  }
  async run(now,archive){
    const worker=this.worker=new Worker(new URL('./rollup.js',import.meta.url),{
      workerData:{rollup:true,path:this.manager.options.databasePath,now,archive},
      resourceLimits:{maxOldGenerationSizeMb:96}
    });
    const timer=setTimeout(()=>void worker.terminate(),12000);
    try{
      const {record,daily}=await new Promise((resolve,reject)=>{
        worker.once('message',resolve);worker.once('error',reject);worker.once('exit',()=>reject(Error()));
      });
      if(!this.closed&&record.updates.length){
        await this.manager.request('analysis.persist',{type:'world-hours',record});
      }
      this.state=daily;
    }finally{clearTimeout(timer);await worker.terminate();}
  }
  async stop(){this.closed=true;await this.worker?.terminate();await this.pending;}
}
if(parentPort&&workerData?.rollup){
  const {path,now,archive}=workerData;
  const db=new Database(path,{readonly:true,fileMustExist:true,timeout:250});
  try{
    const record=db.transaction(()=>planHours(db,now))();
    let daily='inactive';
    if(archive){
      try{
        const hours=validHours(db,now);
        if((readMeta(db,'news.meta',{}).rightsEpoch??0)===record.rights){
          const updates=new Map(record.updates.map(h=>[h.at,h]));
          archiveDays(historyRoot,hours.map(h=>({...h,...updates.get(h.at)})),now);
          daily='ready';
        }
      }catch{daily='unavailable';}
    }
    parentPort.postMessage({record,daily});
  }finally{db.close();}
}
