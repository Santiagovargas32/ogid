import {constants} from 'node:fs';
import {open,lstat,realpath,link,unlink} from 'node:fs/promises';
import {join,dirname,basename,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import pkg from '../package.json' with {type:'json'};
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';
import {admittedGeneration} from './maintenanceAdmission.js';
import {diskError} from './volumeBudget.js';

const policy=RUNTIME_POLICY.storage.generationLab;
const reject=code=>{throw Object.assign(Error(code),{code,notExecuted:true});};
const uncertain=error=>Object.assign(Error('Reconcile cut before retry',{cause:error}),{
  code:'STORAGE_OUTCOME_UNKNOWN',causeCode:error.code,reason:error.reason,notExecuted:false
});
const checkId=id=>{if(typeof id!=='string'||!/^[a-z0-9-]{1,32}$/.test(id))reject('BACKUP_BAD_ID');};
const elapsed=start=>Math.round(performance.now()-start);
const present=async path=>{
  try{await lstat(path);return true;}
  catch(error){if(error.code!=='ENOENT')throw error;return false;}
};

// The lifecycle owner supplies the clock and the committed revision.
export function generationDue({now,createdAt,changed,irreversible=false}){
  if(irreversible)return 'before-operation';
  if(!changed)return null;
  return createdAt==null || now-createdAt>=policy.dailyMs?'daily':null;
}

export function generationPeaks(budget,role) {
  const {batchBytes:cap,recoveryBytes,scratchBytes}=budget;
  const safety=recoveryBytes+scratchBytes;
  // Existing images and prior generations are charged by the shared sampler.
  // Reserve additional WAL, staging image (published by hard link), manifest,
  // isolated restore and two independent scratch/recovery allowances.
  return {SSD:cap+safety,[role]:2*cap+policy.manifestBytes+safety};
}

export class StorageGeneration {
  constructor({manager,source,directory,identity,now=Date.now,radar=false}){
    this.radar=radar;
    const simulated=manager.volumes.simulated && process.env.NODE_ENV==='test';
    if(simulated){
      const {archiveMount,archiveDirectory}=manager.volumes.policy;
      if(directory!==join(archiveMount,archiveDirectory)||dirname(archiveMount)!==dirname(source) ||
          !basename(dirname(source)).startsWith('ogid-generation-') || dirname(dirname(source))!==tmpdir())throw diskError('wrong-mount');
    }else if(radar){
      const {archiveMount,archiveDirectory}=RUNTIME_POLICY.storage.volumeBudget;
      if(!manager.options?.localRadar || manager.options.localDemo || manager.options.databasePath!==source ||
          manager.volumes.simulated || directory!==join(archiveMount,archiveDirectory,'backups') ||
          !identity.isDirectory() || identity.uid!==process.getuid() || identity.dev!==manager.volumes.disks.HDD.last?.dev)
        throw diskError('wrong-mount');
    }else if(!manager.options?.localDemo || manager.options.databasePath!==source ||
       !manager.volumes.disks.LAB || !basename(directory).startsWith('ogid-generation-') ||
       dirname(directory)!==tmpdir() || !directory.startsWith('/tmp/'))throw diskError('wrong-mount');
    const role=simulated||radar?'HDD':'LAB';
    Object.assign(this,{manager,source,directory,now,role,identity:{dev:identity.dev,ino:identity.ino}});
    this.peaks=generationPeaks(manager.volumes.policy,role);
    this.state={phase:'idle',created:null,verified:null,restored:null,deferred:null};
  }

  status(){
    const at=this.state.created?.at;
    const verifiedAt=this.state.verified?.cutAt;
    const ageMs=at==null?null:Math.max(0,this.now()-at);
    return {...structuredClone(this.state),laboratory:!this.radar,ageMs,
      overdue:verifiedAt==null?null:this.now()-verifiedAt>=policy.dailyMs,target:this.radar?'HDD':this.role==='LAB'?'tmpfs':'simulated'};
  }

  async run(phase,handler,signal) {
    if(this.busy)throw diskError('maintenance-busy');
    this.busy=true;
    this.state.phase=phase;
    this.state.deferred=null;
    try{
      if(this.radar){
        const {policy,disks}=this.manager.volumes;
        const current=disks.SSD.last?.usedBytes;
        if(!Number.isSafeInteger(current))throw diskError('sample-unavailable');
        this.maxBytes=Math.min(policy.SSD.quotaBytes,Math.max(current,this.state.created?.bytes||0)+policy.batchBytes);
        this.peaks.HDD=generationPeaks(policy,'HDD').HDD+2*(this.maxBytes-policy.batchBytes);
      }
      const result=await admittedGeneration(this.manager,this.peaks,async ops=>{
        const dir=await open(this.directory,constants.O_DIRECTORY|constants.O_NOFOLLOW);
        try{
          const base='/proc/self/fd/'+dir.fd;
          const boundary=async()=>{
            await ops.boundary();
            const st=await dir.stat();
            const observed=this.manager.volumes.disks[this.role].last;
            if(st.ino!==this.identity.ino || st.dev!==this.identity.dev || st.uid!==process.getuid() ||
              (st.mode&0o777)!==0o700 || await realpath(base)!==resolve(this.directory) ||
              (this.radar && !this.manager.volumes.simulated && observed.dev!==st.dev) ||
              (this.role==='LAB' && (observed.dev!==st.dev || observed.type!=='tmpfs')))throw diskError('mount-changed');
          };
          await boundary();
          return await handler({dir,base,boundary,native:ops.native});
        }finally{await dir.close();}
      },{signal});
      this.state.phase='idle';
      return result;
    } catch(error){
      this.state.phase=error.code==='STORAGE_OUTCOME_UNKNOWN'?'uncertain':'deferred';
      this.state.deferred={at:this.now(),reason:error.reason||error.details?.reason||error.causeCode||error.code||'unknown'};
      throw error;
    }finally{this.busy=false;}
  }

  async proof(id,ops,expected,restoreName){
    await ops.boundary();
    try{
      return await ops.native({operation:restoreName?'lab.restore':'lab.proof',
        databasePath:join(this.directory,id+'.sqlite'),
        input:{...this.identity,radar:this.radar,maxBytes:this.maxBytes,sha256:expected,name:restoreName}});
    }catch(error){
      if(error.code==='BACKUP_HASH')throw Object.assign(Error('SHA-256 mismatch'),{code:error.code});
      throw error;
    }
  }

  async publish(id,{point=()=>{},spawn,signal}={}){
    checkId(id);
    return this.run('creating',async ops=>{
      const start=performance.now();
      const destination=join(this.directory,id+'.sqlite');
      const marker=join(ops.base,id+'.json'),draft=join(ops.base,id+'.pending');
      if(await present(destination)||await present(marker)||await present(draft))reject('EEXIST');
      const measure=await ops.native({operation:'file.measure',databasePath:this.source,input:{destination,lab:true}});
      const maxBytes=this.maxBytes??this.manager.volumes.policy.batchBytes;
      const ssd=this.manager.volumes.disks.SSD.last;
      if(measure.targetDevice!==this.identity.dev || (this.role==='LAB'||this.radar&&!this.manager.volumes.simulated) &&
        (measure.sourceDevice!==ssd.dev || measure.sourceDevice===measure.targetDevice))throw diskError('wrong-mount');
      if(measure.bytes>maxBytes)throw diskError('insufficient-space');
      await ops.boundary();
      try{
        const copy=await ops.native({operation:'file.copy',databasePath:this.source,targetDev:this.identity.dev,
          input:{destination,lab:true,directoryIno:this.identity.ino,sourceIno:measure.sourceIno,sourceDev:measure.sourceDevice,maxBytes}},spawn);
        if(!copy.verified || copy.bytes>maxBytes)reject('BACKUP_CHECK_FAILED');
        const at=this.now(),durationMs=elapsed(start);
        this.state.created={id,at,durationMs,bytes:copy.bytes,progress:copy.progress};
        this.state.phase='verifying';
        const checking=performance.now();
        const proof=await this.proof(id,ops);
        if(proof.bytes!==copy.bytes)reject('BACKUP_IDENTITY_CHANGED');
        const assertImage=async()=>{
          const stat=await lstat(join(ops.base,id+'.sqlite'),{bigint:true});
          if(!stat.isFile() || Object.keys(copy.identity).some(key=>String(stat[key])!==copy.identity[key]))
            reject('BACKUP_IDENTITY_CHANGED');
        };
        await assertImage();
        const info={id,format:1,app:pkg.version,at,references:[],...proof};
        const data=JSON.stringify(info);
        if(Buffer.byteLength(data)>policy.manifestBytes)reject('BACKUP_MANIFEST');
        await ops.boundary();
        const file=await open(draft,'wx',0o600);
        let identity;
        try{await file.writeFile(data);await file.sync();identity=await file.stat();}
        finally{await file.close();}
        await ops.dir.sync();
        await point('before');
        await ops.boundary();
        const current=await lstat(draft);
        if(current.ino!==identity.ino || current.ctimeMs!==identity.ctimeMs || !current.isFile())reject('BACKUP_IDENTITY_CHANGED');
        await assertImage();
        await link(draft,marker);
        await ops.dir.sync();
        await point('after');
        await ops.boundary();
        if((await lstat(draft)).ino!==identity.ino)reject('BACKUP_IDENTITY_CHANGED');
        await unlink(draft);
        await ops.dir.sync();
        this.state.verified={id,cutAt:at,at:this.now(),durationMs:elapsed(checking)};
        return info;
      }catch(error){throw uncertain(error);}
    },signal);
  }

  async reconcile(id,ops) {
    const start=performance.now();
    const marker=await open(join(ops.base,id+'.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    let info;
    try{
      const st=await marker.stat();
      if(!st.isFile() || st.uid!==process.getuid() || st.dev!==this.identity.dev ||
        st.size>policy.manifestBytes || (st.mode&0o777)!==0o600)reject('BACKUP_MANIFEST');
      info=JSON.parse(await marker.readFile('utf8'));
    }finally{await marker.close();}
    if(!Number.isSafeInteger(info.at)||info.at<0||info.at>this.now()||!/^[a-f0-9]{64}$/.test(info.sha256))reject('BACKUP_MANIFEST');
    if(this.radar && (!Number.isSafeInteger(info.bytes) || info.bytes>this.maxBytes))reject('BACKUP_SIZE');
    const proof=await this.proof(id,ops,info.sha256);
    if(!isDeepStrictEqual(info,{id,format:1,app:pkg.version,at:info.at,references:[],...proof}))reject('BACKUP_MANIFEST');
    this.state.verified={id,cutAt:info.at,at:this.now(),durationMs:elapsed(start)};
    if(!this.state.created || this.state.created.at<info.at)this.state.created={id,at:info.at,bytes:info.bytes};
    return {info,proof};
  }

  async restore(id,{signal}={}){
    checkId(id);
    return this.run('restoring',async ops=>{
      const start=performance.now();
      const {info,proof}=await this.reconcile(id,ops);
      const name=randomUUID().replaceAll('-','')+'.restore';
      await ops.boundary();
      try{
        const restored=await this.proof(id,ops,info.sha256,name);
        if(!isDeepStrictEqual(restored,proof))reject('BACKUP_CUT');
        await ops.boundary();
        const elapsedMs=elapsed(start);
        this.state.restored={id,at:this.now(),durationMs:elapsedMs};
        return {id,restored:this.radar?null:join(this.directory,name),cut:restored.cut,ageMs:this.now()-info.at,elapsedMs};
      }catch(error){throw uncertain(error);}
    },signal);
  }
}

export class LabGeneration extends StorageGeneration {
  constructor(options){super({...options,radar:false});}
}
