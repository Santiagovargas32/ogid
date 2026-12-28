// Isolated process + its SQLite workers only. Log attempts even if a caller
// catches an exception. Only the two loopback endpoints in the fixture exist.
import {syncBuiltinESMExports,registerHooks} from 'node:module';
import threads from 'node:worker_threads';
import children from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import Database from 'better-sqlite3';

const audit=kind=>fs.appendFileSync(process.env.PROBE_LOG,kind+'\n');
function reject(kind){audit(kind);throw Error('Unexpected '+kind);}
audit(threads.isMainThread?'main':'worker');
if (threads.isMainThread) {
  threads.Worker=class extends threads.Worker {
    constructor(url,options){
      if(!/\/storage\/(storageWorker|walCheckpointWorker|resourcePressureWorker|volumeSample)\.js$/.test(String(url)))reject('worker-discovery');
      super(url,{...options,execArgv:['--import',import.meta.url]});
    }
  };
}
for(const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']){
  intercept(children,name,(file,args)=>{
    const call=JSON.stringify(args);
    if(name==='execFileSync' && file==='git' &&
       ['["rev-parse","HEAD"]','["status","--porcelain","--untracked-files=normal"]'].includes(call)) return;
    reject('child');
  });
}
function intercept(target,key,check){
  target[key]=new Proxy(target[key],{apply(fn,self,args){
    check(...args);
    return Reflect.apply(fn,self,args);
  }});
}
const model=path=>{
  if(String(path).includes(process.env.PROBE_MODELS))reject('model-access');
};
for(const name of ['access','readFile','readdir','opendir','stat','lstat','open','realpath']){
  for(const [object,key] of [[fs,name],[fs,name+'Sync'],[fs.promises,name]])intercept(object,key,model);
}
registerHooks({resolve(spec,context,next){
  if(/\/(?:agent|ai)\/|opencode|llama|nvidia|openai|ollama/i.test(spec))reject('inference-import');
  return next(spec,context);
}});
intercept(net.Socket.prototype,'connect',(...args)=>{
  const target=Array.isArray(args[0])?args[0][0]:args[0];
  const host=target?.host??args[1],port=Number(target?.port??target);
  if(host!=='127.0.0.1' || ![Number(process.env.PROBE_NEWS_PORT),globalThis.probeHttpPort].includes(port))reject('connection');
});
for (const name of ['prepare','exec'])intercept(Database.prototype,name,sql=>{
  if(/\b(?:agent_\w+|ai_enrichments)\b/i.test(sql))reject('model-query');
});
syncBuiltinESMExports();
