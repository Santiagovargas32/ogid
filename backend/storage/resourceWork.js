import {resolve} from 'node:path';
import {readFile} from 'node:fs/promises';
import {fork} from 'node:child_process';
import {storageOperationContract} from '../contracts/storageOperations.js';

// Estimate additional bytes only. The physical WAL and indexes are already
// included in the observed files. Control uses the headroom held back below.
export function storagePeak(operation,input,encodedBytes,policy) {
  const {resourceClass:kind,pureRead,role}=storageOperationContract(operation,input);
  const optional=!['commit','control'].includes(kind);
  const costly=['heavy','maintenance','acquisition'].includes(kind);
  if(pureRead&&!costly || kind==='control')return null;
  const recovery=policy.recoveryBytes;
  const scratch=operation==='agent.snapshot'?512*2**20:costly?policy.scratchBytes:0;
  const writes=!pureRead && role!=='analysis';
  const batch=operation==='storage.import'?320*2**20:costly?policy.batchBytes:2**20;
  const data=writes?Math.max(batch,encodedBytes*4):0;
  const wal=writes?Math.min(data,128*2**20):0;
  const peaks={SSD:data+wal+scratch+recovery};
  if(operation==='storage.import'&&usesArchive(input.paths,policy.archiveMount))peaks.HDD=0;
  return {peaks,optional,costly,writes,walBytes:wal};
}

export function usesArchive(paths,mount){
  return Object.values(paths??{}).some(p=>typeof p==='string'?resolve(p).startsWith(mount+'/'):
    p&&typeof p==='object'&&Object.values(p).some(value=>typeof value==='string'&&resolve(value).startsWith(mount+'/')));
}

// SIGKILL can interrupt a native SQLite scan in a dedicated read-only process.
// A terminated worker thread alone cannot interrupt a synchronous addon call.
// Settle only on exit/close, including when a result raced cancellation.
export function nativeTask(job,{signal,timeoutMs,spawn=fork,onProgress}={}) {
  signal?.throwIfAborted();
  const child=spawn(new URL('./nativeStorageTask.js',import.meta.url),[],{
    execArgv:[],serialization:'advanced',stdio:['ignore','ignore','ignore','ipc'],
    env:{TZ:'UTC',NODE_ENV:process.env.NODE_ENV||'production'}
  });
  return new Promise((resolve,reject)=>{
    let reply,failure;
    let sampling=false,last=0;
    // Process read counters are a liveness hint, not completed pages or a
    // reason to extend the absolute deadline. Never poll from GET /health.
    const progress=onProgress?setInterval(async()=>{
      if(sampling||!child.pid)return;
      sampling=true;
      try{
        const io=await readFile('/proc/'+child.pid+'/io','utf8');
        const read=Number(/^rchar:\s*(\d+)/m.exec(io)?.[1]);
        if(read>last){last=read;onProgress(read);}
      }catch{/* exited, or procfs is unavailable */}
      finally{sampling=false;}
    },1000):null;
    const stop=reason=>{
      failure??=reason;
      if(child.exitCode===null&&!child.killed)child.kill('SIGKILL');
    };
    const abort=()=>stop(signal.reason);
    const timer=setTimeout(()=>stop(Object.assign(Error('Storage deadline'),{code:'STORAGE_READ_TIMEOUT'})),timeoutMs);
    signal?.addEventListener('abort',abort,{once:true});
    child.once('error',stop);
    child.once('message',value=>{reply=value;});
    child.once('close',code=>{
      clearInterval(progress);clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      if(failure)return reject(failure);
      if(code!==0||!reply||reply.error)return reject(Object.assign(Error('Storage task failed'),reply?.error??{code:'STORAGE_READ_FAILED'}));
      resolve(reply.result);
    });
    child.send(job,error=>{if(error)stop(error);});
  });
}
