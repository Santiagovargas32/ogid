import {isDeepStrictEqual} from 'node:util';
import {join} from 'node:path';
import {lstat,stat,realpath,readdir} from 'node:fs/promises';
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';
import {diskError} from './volumeBudget.js';
import {StorageGeneration,generationDue} from './labGeneration.js';

const {archiveMount,archiveDirectory}=RUNTIME_POLICY.storage.volumeBudget;
const backups=join(archiveMount,archiveDirectory,'backups');
const checkMount=async(manager,uuid)=>{
  const {volumes}=manager;
  manager.pressure.assert('maintenance');
  await volumes.refresh('HDD');
  const status=volumes.status('HDD');
  if(!status.valid || status.reason)throw diskError(status.reason);
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(uuid))throw diskError('wrong-mount');
  const device=await stat(join('/dev/disk/by-uuid',uuid));
  const identity=await lstat(backups);
  if(!device.isBlockDevice() || identity.dev!==device.rdev || identity.dev!==volumes.disks.HDD.last.dev ||
    !identity.isDirectory() || await realpath(backups)!==backups || (identity.mode&0o777)!==0o700 ||
    identity.uid!==process.getuid())throw diskError('wrong-mount');
  return identity;
};

export function latestRadarCut(names) {
  const ids=names.filter(name=>/^radar-\d{13}\.json$/.test(name)).map(name=>name.slice(0,-5)).sort();
  const files=new Set(names);
  if(names.some(name=>/^radar-\d{13}\.sqlite$/.test(name)&&!files.has(name.slice(0,-7)+'.json')) ||
     ids.some(id=>!files.has(id+'.sqlite')))throw diskError('incomplete-generation');
  return ids.at(-1);
}

// A receipt is a record of the last successful restore. A match avoids
// writing an identical trial image on every restart. This is not a new proof.
async function identityAt(base,id){
  const files=[];
  for(const suffix of ['.sqlite','.json','.sqlite-wal','.sqlite-journal']){
    const s=await lstat(join(base,id+suffix),{bigint:true}).catch(error=>{
      if(error.code!=='ENOENT')throw error;
    });
    if(!s && files.length>=2)continue;
    if(!s?.isFile() || s.uid!==BigInt(process.getuid()) || s.nlink!==1n ||
       (s.mode&0o777n)!==0o600n || (files.length>=2 && s.size!==0n))throw diskError('invalid-file');
    files.push([s.dev,s.ino,s.ctimeNs,s.size].map(String));
  }
  return files;
}

// Invoked by the existing collection owner after the committed projection.
// A failed archive never prevents the live cut from reaching the browser.
export class RadarMaintenance {
  constructor(manager,uuid){
    this.manager=manager;
    this.uuid=uuid;
    this.controller=new AbortController();
    manager.generationStatus=()=>this.status();
  }
  status(){
    const current=this.generation?.status()??{target:'HDD',laboratory:false,phase:'waiting'};
    if(this.deferred){
      current.phase=current.phase==='uncertain'?'uncertain':'deferred';
      current.deferred=this.deferred;
    }
    if(this.timer && current.verified?.id!==current.restored?.id && !current.deferred)current.phase='restoring';
    return {...current,reclaim:this.reclaim};
  }
  schedule(revision){
    if(!this.running && revision)this.defer(revision);
  }
  defer(revision){
    if(this.controller.signal.aborted || this.timer)return;
    this.timer=setTimeout(()=>{
      this.timer=null;
      this.task=this.tick(revision);
    },15000);
    this.timer.unref();
  }
  async tick(revision){
    if(this.controller.signal.aborted || this.running || !revision)return;
    this.running=true;
    const signal=this.controller.signal;
    try{
      this.deferred=null;
      const identity=await checkMount(this.manager,this.uuid);
      const gen=this.generation??=new StorageGeneration({manager:this.manager,source:this.manager.options.databasePath,
        directory:backups,identity,radar:true});
      if(identity.dev!==gen.identity.dev||identity.ino!==gen.identity.ino)throw diskError('mount-changed');
      let receipt;
      if(this.head && !isDeepStrictEqual(this.head.files,await identityAt(backups,this.head.id)))
        throw diskError('invalid-file');
      if(!this.head){
        const previous=await this.manager.request('runtime.load',{kind:'radar.restore'},{signal});
        const found=await gen.run('checking',async ops=>{
          const id=latestRadarCut(await readdir(ops.base));
          if(id)return {id,files:await identityAt(ops.base,id)};
        },signal);
        if(found && previous?.restored?.id===found.id && isDeepStrictEqual(previous.files,found.files)){
          const {created,verified,restored,cursor}=previous;
          Object.assign(gen.state,{created,verified,restored});
          this.head={...found,at:verified.cutAt,cursor};
        }else if(found)receipt=await this.confirm(gen,found.id,signal);
      }
      if(generationDue({now:Date.now(),createdAt:this.head?.at,changed:revision!==this.head?.cursor})){
        this.head=null;
        await gen.publish('radar-'+Date.now(),{signal});
        // Let the disk settle between the SQLite capture and restore.
        this.defer(revision);
        return;
      }
      this.reclaim=await this.manager.request('storage.reclaimRadar',{receipt},{signal});
    }catch(error){
      this.head=null;
      this.deferred={at:Date.now(),reason:error.reason||error.details?.reason||error.causeCode||error.code||'unknown'};
    }finally{this.running=false;}
  }
  async confirm(gen,id,signal){
    const before=await gen.run('checking',ops=>identityAt(ops.base,id),signal);
    const {cut}=await gen.restore(id,{signal});
    const files=await gen.run('checking',ops=>identityAt(ops.base,id),signal);
    if(!isDeepStrictEqual(before,files))throw diskError('invalid-file');
    const {created,verified,restored}=gen.status();
    this.head={id,files,at:verified.cutAt,cursor:cut.cursor};
    return {files,created,verified,restored,cursor:cut.cursor};
  }
  async stop(){
    this.controller.abort();
    clearTimeout(this.timer);
    await this.task;
  }
}
