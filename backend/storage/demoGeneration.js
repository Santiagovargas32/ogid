import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {lstat,mkdtemp,realpath,readdir,rmdir,statfs,unlink} from 'node:fs/promises';
import {LabGeneration} from './labGeneration.js';
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';
import {diskError,marginBytes} from './volumeBudget.js';

const temp=RUNTIME_POLICY.storage.generationLab.tmpfs;
const same=(a,b)=>a.dev===b.dev && a.ino===b.ino && a.uid===b.uid;

// Called only by the explicit local demo flag. Never redirect a failed
// operational backup here. An interrupted or unrecognized set is preserved.
export function demoGeneration(manager){
  if(!manager.options.localDemo)throw diskError('wrong-mount');
  let directory,identity,lab,files;
  const controller=new AbortController();
  const status={laboratory:true,target:'tmpfs',phase:'preparing'};
  manager.generationStatus=()=>lab ? {...lab.status(),...(status.deferred?status:{})} : status;
  const run=async()=>{
    manager.pressure.assert('maintenance');
    const parent=tmpdir();
    const [stats,volume]=await Promise.all([lstat(parent),statfs(parent)]);
    if((parent!=='/tmp'&&!parent.startsWith('/tmp/')) || await realpath(parent)!==parent ||
      !stats.isDirectory() || volume.type!==0x01021994 || stats.dev===(await lstat('/')).dev ||
      stats.dev===manager.volumes.disks.SSD.last?.dev)throw diskError('wrong-mount');
    const budget=manager.volumes.policy;
    const peak=2*budget.batchBytes+budget.scratchBytes+budget.recoveryBytes+RUNTIME_POLICY.storage.generationLab.manifestBytes;
    if(volume.ffree<16 || marginBytes(temp.quotaBytes,0,volume.bavail*volume.bsize,temp.floorBytes)<peak)
      throw diskError('insufficient-space');
    directory=await mkdtemp(join(parent,'ogid-generation-'));
    identity=await lstat(directory);
    if(identity.dev!==stats.dev || !identity.isDirectory())throw diskError('mount-changed');
    await manager.volumes.attachLab(directory);
    lab=new LabGeneration({manager,source:manager.options.databasePath,directory,identity});
    const options={signal:controller.signal};
    const info=await lab.publish('demo',options);
    const result=await lab.restore(info.id,options);
    const allowed=new Set(['demo.json']);
    for(const image of ['demo.sqlite',basename(result.restored)]){
      for(const suffix of ['','-shm','-wal'])allowed.add(image+suffix);
    }
    const owned=new Map();
    for(const name of await readdir(directory)){
      if(!allowed.has(name))throw diskError('invalid-file');
      const s=await lstat(join(directory,name));
      if(!s.isFile() || s.nlink!==1 || s.dev!==identity.dev || s.uid!==identity.uid)throw diskError('invalid-file');
      owned.set(name,s);
    }
    files=owned;
  };
  const task=run().catch(error=>{
    if(lab?.status().deferred)return;
    status.phase='deferred';
    status.deferred={at:Date.now(),reason:error.reason||error.details?.reason||error.code||'unknown'};
    console.warn('OGID · ensayo aplazado · '+status.deferred.reason);
  });
  return async()=>{
    controller.abort();
    await task;
    // Children have closed. The tmpfs probe is stopped before disposal.
    if(!directory)return;
    const disk=manager.volumes.disks.LAB;
    if(disk){
      clearInterval(disk.timer);
      await disk.probe.close();
      await disk.flight;
    }
    if(!identity || !same(identity,await lstat(directory)) || await realpath(directory)!==directory)throw diskError('mount-changed');
    const names=await readdir(directory);
    if(names.length!==(files?.size??0))throw Error('Generation preserved for reconciliation');
    for(const name of names){
      const recorded=files.get(name),current=await lstat(join(directory,name));
      if(!recorded || !same(recorded,current) || recorded.ctimeMs!==current.ctimeMs)throw diskError('invalid-file');
    }
    let bytes=0;
    for(const name of names){bytes+=files.get(name).size;await unlink(join(directory,name));}
    await rmdir(directory);
    console.log('OGID · ensayo tmpfs liberado · '+bytes+' B');
  };
}
