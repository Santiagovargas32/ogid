import {Worker} from 'node:worker_threads';
import {AppError} from '../utils/error.js';
import {getOperation,parseOperationQuery} from '../contracts/ogidOperations.js';
import {countryNumbers} from '../utils/radarCountries.js';

let readers=0,catalog=new Map();
const unavailable=()=>new AppError('Archivo temporalmente ocupado.',503,'WORLD_BUSY');
export const worldRead=op=>async(req,res)=>{
  let input;
  try{
    input=parseOperationQuery(req.query,getOperation(op));
    for(const v of [input.from,input.to])if(v&&new Date(v).toISOString().slice(0,10)!==v)throw Error();
    if(input.from&&input.to&&input.from>input.to)throw Error();
    if(input.country&&!Object.hasOwn(countryNumbers,input.country))throw Error();
  }catch{throw new AppError('Filtros de archivo inválidos.',400,'WORLD_FILTER');}
  const {storageManager:storage,worldHistory}=req.app.locals;
  const path=storage.options.databasePath;
  if(!path||path===':memory:')return res.json({ok:true,data:{items:[],coverage:{partial:true,reason:'requires-sqlite'}}});
  if(readers>=2)throw unavailable();
  const disk=storage.getStatus().volumes?.HDD;
  const hdd=worldHistory&&disk?.valid&&!disk.simulated;
  const worker=new Worker(new URL('../services/world/read.js',import.meta.url),{
    workerData:{world:true,path,op,input,hdd,catalog:hdd&&['world.archive','coverage.status'].includes(op)?catalog:null},resourceLimits:{maxOldGenerationSizeMb:128}});
  readers++;
  const stop=()=>void worker.terminate();
  const timer=setTimeout(stop,8000);
  res.once('close',stop);
  try{
    const {result:data,catalog:updated}=await new Promise((resolve,reject)=>{
      worker.once('message',resolve);
      worker.once('error',()=>reject(unavailable()));
      worker.once('exit',()=>reject(unavailable()));
    });
    if(updated)catalog=updated;
    if(data.error)throw new AppError('Cambió el archivo. Reinicia la consulta.',410,data.error);
    res.json({ok:true,data});
  }catch(error){
    if(!res.destroyed)throw error;
  }finally{
    clearTimeout(timer);
    res.off('close',stop);
    await worker.terminate();
    readers--;
  }
};
