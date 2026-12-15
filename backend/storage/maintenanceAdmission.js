import {onArchiveVolume} from './volumeGuard.js';
import {join,resolve,sep} from 'node:path';
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';
import {ResourceAdmission,pressureError} from './resourceAdmission.js';
import {VolumeBudget,diskError} from './volumeBudget.js';
import {nativeTask,usesArchive} from './resourceWork.js';
import {randomUUID} from 'node:crypto';

// For explicit operator actions only. Online callers pass the existing manager
// to share its writer's admissions. Standalone commands never open a writer.
export async function admittedMaintenance(operation,filename,input={},manager,{signal}={}){
  signal?.throwIfAborted();
  const databasePath=resolve(filename);
  const policy=manager?.volumes?.policy??RUNTIME_POLICY.storage.volumeBudget;
  const remote=p=>onArchiveVolume(p,policy.archiveMount);
  const source=remote(databasePath)?'HDD':'SSD';
  const destination=input.destination?resolve(input.destination):null;
  const target=destination&&remote(destination)?'HDD':'SSD';
  const legacy=operation.startsWith('file.legacy');
  const writing=operation==='file.copy'||operation==='file.legacyBackup';
  const timeoutMs=RUNTIME_POLICY.storage.maintenanceTimeoutMs;
  const pressure=manager?.pressure??new ResourceAdmission();
  // Existing isolated test commands use tmpfs and do not represent the pilot
  // disks. Tests of admission provide an enabled manager with measured volumes.
  const standalone=!manager;
  const volumes=standalone?(process.env.NODE_ENV==='test'?null:new VolumeBudget({
    databasePath:source==='SSD'?databasePath:join(process.cwd(),'data/sqlite/ogid.sqlite')
  })):manager.volumes;
  const id=randomUUID(),abort=new AbortController();
  const options={signal:signal?AbortSignal.any([signal,abort.signal]):abort.signal,timeoutMs};
  const stop=()=>abort.abort(pressureError(pressure.status(),!started));
  const check=()=>{
    if(options.signal.aborted)return;
    if(pressure.status().state!=='normal')return stop();
    if(reserved){
      try{volumes.checkRunning(id);}catch(reason){abort.abort(reason);}
    }else for(const role of affected){
      const disk=volumes?.status(role);
      if(disk&&!disk.valid)return abort.abort(diskError(disk.reason));
    }
  };
  const affected=new Set([source,...(writing?[target]:[])]);
  if(legacy&&usesArchive(input.paths,policy.archiveMount))affected.add('HDD');
  let reserved=false,started=false,failureCode;
  try {
    if(standalone){await pressure.start();await volumes?.start();}
    pressure.assert('maintenance');
    if(!pressure.acquire(id))throw diskError('maintenance-busy');
    pressure.on('sample',check);
    if(volumes){
      await Promise.all([...affected].map(role=>volumes.refresh(role)));
      volumes.on('sample',check);
      check();options.signal.throwIfAborted();
      if(destination && target==='HDD'&&!destination.startsWith(join(policy.archiveMount,policy.archiveDirectory)+sep))throw diskError('wrong-mount');
      const peaks=Object.fromEntries([...affected].map(role=>[role,0]));
      if(writing){
        let size=policy.batchBytes*8;
        if(!legacy){
          const measure=await nativeTask({operation:'file.measure',databasePath,input:{destination}},options);
          const from=volumes.disks[source].last.dev,to=volumes.disks[target].last.dev;
          if((source===target)!==(measure.sourceDevice===measure.targetDevice) ||
            from!=null&&from!==measure.sourceDevice || to!=null&&to!==measure.targetDevice)throw diskError('wrong-mount');
          size=measure.bytes;
        }
        peaks[target]=size+policy.recoveryBytes+policy.scratchBytes;
      }
      // Inspections also need scratch space and a recovery reserve.
      if(!writing)peaks[source]=policy.scratchBytes+policy.recoveryBytes;
      volumes.reserve(id,{peaks,writes:writing,optional:true,walBytes:0});reserved=true;
      volumes.dispatch(id);
    }
    options.signal.throwIfAborted();
    pressure.dispatch('maintenance');
    started=true;
    const targetDev=writing&&volumes?volumes.disks[target].last.dev:null;
    return await nativeTask({operation,databasePath,targetDev,input:{...input,destination,maxBytes:policy.batchBytes*8}},options);
  } catch(error){
    failureCode=error.code;
    if(writing&&started)throw Object.assign(Error('Check candidate before retrying'),{
      code:'STORAGE_OUTCOME_UNKNOWN',causeCode:error.code,notExecuted:false
    });
    throw error;
  } finally {
    pressure.off('sample',check);volumes?.off('sample',check);
    if(reserved)volumes.finish(id,failureCode);
    pressure.release(id);
    if(standalone){await volumes?.close();await pressure.close();}
  }
}

// A generation spans several native calls. Keep the same owner, deadline and
// peak until the final child has exited, even on cancellation or loss of ACK.
export async function admittedGeneration(manager,peaks,work,{signal}={}) {
  const {pressure,volumes}=manager;
  const id=randomUUID(),abort=new AbortController();
  const timeout=RUNTIME_POLICY.storage.generationLab.timeoutMs;
  const deadline=performance.now()+timeout;
  const roles=Object.keys(peaks);
  const refresh=()=>Promise.all(roles.map(role=>volumes.refresh(role)));
  const cancel=()=>abort.abort(signal.reason);
  const guard=()=>{
    try {pressure.assert('maintenance');volumes.checkRunning(id);}
    catch(error){abort.abort(error);}
  };
  const boundary=async()=>{
    abort.signal.throwIfAborted();
    await volumes.boundary(id);
    guard();
    abort.signal.throwIfAborted();
  };
  signal?.throwIfAborted();
  pressure.assert('maintenance');
  if(!pressure.acquire(id))throw diskError('maintenance-busy');
  const timer=setTimeout(()=>abort.abort(Object.assign(Error('Generation deadline'),{code:'STORAGE_READ_TIMEOUT'})),timeout);
  signal?.addEventListener('abort',cancel,{once:true});
  let failure;
  try {
    await refresh();
    pressure.assert('maintenance');
    volumes.reserve(id,{peaks,writes:true,optional:true,walBytes:0});
    pressure.dispatch('maintenance');
    volumes.dispatch(id);
    pressure.on('sample',guard);
    volumes.on('sample',guard);
    const native=async(job,spawn)=>{
      await boundary();
      const result=await nativeTask(job,{signal:abort.signal,spawn,timeoutMs:Math.max(1,deadline-performance.now())});
      await boundary();
      return result;
    };
    return await work({native,boundary});
  }catch(error){failure=error.causeCode||error.code;throw error;}
  finally{
    clearTimeout(timer);
    signal?.removeEventListener('abort',cancel);
    pressure.off('sample',guard);
    volumes.off('sample',guard);
    volumes.finish(id,failure);
    try{await refresh();}finally{pressure.release(id);}
  }
}
