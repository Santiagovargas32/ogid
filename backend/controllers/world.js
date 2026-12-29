import {Worker} from 'node:worker_threads';
import {AppError} from '../utils/error.js';
import {getOperation,parseOperationQuery} from '../contracts/ogidOperations.js';
import {countryNumbers} from '../utils/radarCountries.js';

const catalog=new Map(),jobs=new Map(),pending=[];
let readers=0;
const unavailable=()=>new AppError('Archivo temporalmente ocupado.',503,'WORLD_BUSY');
function pump(){
  while(readers<2&&pending.length){
    const job=pending.shift();
    if(!job.clients){job.reject(unavailable());continue;}
    readers++;
    execute(job).then(job.resolve,job.reject).finally(()=>{readers--;pump();});
  }
}
async function execute(job){
  const {path,op,input,hdd}=job;
  const cached=hdd&&['world.archive','coverage.status','countries.comparison'].includes(op);
  const worker=job.worker=new Worker(new URL('../services/world/read.js',import.meta.url),{
    workerData:{world:true,path,op,input,hdd,catalog:cached?catalog:null},resourceLimits:{maxOldGenerationSizeMb:128}});
  const timer=setTimeout(()=>void worker.terminate(),8000);
  try{
    const {result,catalog:updated}=await new Promise((resolve,reject)=>{
      worker.once('message',resolve);
      worker.once('error',()=>reject(unavailable()));
      worker.once('exit',()=>reject(unavailable()));
    });
    if(updated){
      catalog.clear();
      for(const [key,value] of updated)catalog.set(key,value);
    }
    if(result.error)throw new AppError('Cambió el archivo. Reinicia la consulta.',410,result.error);
    return result;
  }finally{
    clearTimeout(timer);
    await worker.terminate();
  }
}
export const worldRead=op=>async(req,res)=>{
  let input;
  try{
    input=parseOperationQuery(req.query,getOperation(op));
    for(const v of [input.from,input.to])if(v&&new Date(v).toISOString().slice(0,10)!==v)throw Error();
    if(input.from&&input.to&&input.from>input.to)throw Error();
    if(input.page&&input.cursor)throw Error();
    if(input.country&&!Object.hasOwn(countryNumbers,input.country))throw Error();
    if(op==='countries.comparison'&&(!input.country||input.episode&&input.year))throw Error();
  }catch{throw new AppError('Filtros de archivo inválidos.',400,'WORLD_FILTER');}
  const {storageManager:storage,worldHistory}=req.app.locals;
  const path=storage.options.databasePath;
  if(!path||path===':memory:')return res.json({ok:true,data:{items:[],coverage:{partial:true,reason:'requires-sqlite'}}});
  const status=storage.getStatus(),disk=status.volumes?.HDD;
  if(status.resourcePressure?.critical||status.walCheckpoint?.backpressure)throw unavailable();
  const hdd=!!(worldHistory&&disk?.valid&&!disk.simulated&&!disk.paused);
  const key=JSON.stringify([path,op,hdd,Object.entries(input).sort()]);
  let job=jobs.get(key);
  if(!job){
    if(pending.length>=6)throw unavailable();
    const deferred=Promise.withResolvers();
    job={...deferred,path,op,input,hdd,clients:0};
    pending.push(job);
    jobs.set(key,job);
  }
  job.clients++;
  let done=false;
  const release=()=>{
    if(done)return;
    done=true;
    if(--job.clients===0){
      jobs.delete(key);
      void job.worker?.terminate();
    }
  };
  res.once('close',release);
  pump();
  try{
    const data=await job.promise;
    if(!res.destroyed)res.json({ok:true,data});
  }catch(error){
    if(!res.destroyed)throw error;
  }finally{
    res.off('close',release);
    release();
  }
};
