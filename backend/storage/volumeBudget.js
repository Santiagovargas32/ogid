import {Worker} from 'node:worker_threads';
import {EventEmitter} from 'node:events';
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';

const roles=['SSD','HDD'];
const bytes=value=>Number.isSafeInteger(value)&&value>=0;
export const marginBytes=(quota,used,free,floor,pending=0)=>
  [quota,used,free,floor,pending].every(bytes)?Math.max(0,Math.min(quota-used,free-floor)-pending):0;
export const diskError=(reason,notExecuted=true)=>Object.assign(Error('Storage budget unavailable'),{
  code:'STORAGE_RESOURCE_PRESSURE',statusCode:503,retryAfterMs:1000,reason,notExecuted,
  details:{state:'degraded',reason,notExecuted,retryAfterMs:1000}
});

// Each device has one dedicated worker. A stalled synchronous syscall never
// occupies the libuv pool, nor can a deadline start a second outstanding probe.
export class DeviceProbe {
  constructor(config,make=data=>new Worker(new URL('./volumeSample.js',import.meta.url),{workerData:data,execArgv:[]})){
    this.config=config;this.make=make;
  }
  read(){
    if(this.closed)return Promise.resolve({reason:'probe-failed'});
    if(this.pending)return this.pending;
    if(!this.worker){
      const worker=this.worker=this.make({volumeProbe:this.config});
      worker.on('message',value=>this.done(value));
      worker.on('error',()=>this.done({reason:'probe-failed'}));
      worker.on('exit',()=>{this.worker=null;this.done({reason:'probe-failed'});});
      worker.unref();
    }
    const result=this.pending=new Promise(resolve=>{this.resolve=resolve;});
    this.worker.postMessage('sample');
    return result;
  }
  done(value){this.pending=null;this.resolve?.(value);this.resolve=null;}
  close(){this.closed=true;this.done({reason:'probe-failed'});return this.worker?.terminate();}
}

export class VolumeBudget extends EventEmitter {
  constructor({databasePath,policy=RUNTIME_POLICY.storage.volumeBudget,now=Date.now,probes,
    recoveryMs=RUNTIME_POLICY.storage.resourcePressure.recoveryMs,simulated=false}={}){
    super();
    Object.assign(this,{policy,now,recoveryMs,simulated});
    this.tickets=new Map();
    this.disks=Object.fromEntries(roles.map(role=>[role,{history:[],level:0,version:0,
      probe:probes?.[role]??new DeviceProbe({role,databasePath,mount:policy.archiveMount,directory:policy.archiveDirectory})}]));
    this.deferred=0;
  }
  // The disposable tmpfs probe belongs to this manager and shares the
  // admission ledger. It cannot replace either pilot disk or its policy.
  async attachLab(directory){
    if(this.disks.LAB || this.closed)throw diskError('maintenance-busy');
    this.policy={...this.policy,LAB:RUNTIME_POLICY.storage.generationLab.tmpfs};
    const config={role:'HDD',mount:'/tmp',directory};
    const disk=this.disks.LAB={history:[],level:0,version:0,probe:new DeviceProbe(config)};
    disk.timer=setInterval(()=>void this.refresh('LAB'),this.policy.LAB.intervalMs);
    disk.timer.unref();
    await this.refresh('LAB');
    if(!this.status('LAB').valid || disk.last.type!=='tmpfs')throw diskError('wrong-mount');
  }
  async start(){
    for(const role of roles){
      const disk=this.disks[role];
      disk.timer=setInterval(()=>void this.refresh(role),this.policy[role].intervalMs);
      disk.timer.unref();
    }
    void this.refresh('HDD');
    await this.refresh('SSD');
  }
  async close(){
    this.closed=true;clearTimeout(this.reconcile);
    for(const d of Object.values(this.disks)){
      clearInterval(d.timer);clearTimeout(d.deadline);
      // Do not wait on a device stuck in kernel I/O during shutdown.
      d.probe.close?.()?.catch(()=>{});
    }
  }
  refresh(role){
    const d=this.disks[role];
    if(this.closed)return Promise.resolve();
    if(d.flight)return d.expired?Promise.resolve():d.flight;
    const generation=++d.version;
    d.flight=new Promise(resolve=>{
      d.deadline=setTimeout(()=>{
        d.expired=true;this.observe(role,{reason:'probe-timeout'});resolve();
      },this.policy.probeTimeoutMs);
      Promise.resolve().then(()=>d.probe.read()).catch(()=>({reason:'probe-failed'})).then(row=>{
        clearTimeout(d.deadline);
        if(!d.expired&&!this.closed)this.observe(role,row,generation);
        d.flight=null;d.expired=false;resolve();
      });
    });
    return d.flight;
  }
  observe(role,row,generation=++this.disks[role].version){
    const d=this.disks[role],p=this.policy,now=this.now();
    const previous=d.last;
    let reason=row?.reason;
    if(!reason&&(!row?.identity||!row.device||![row.sampledAt,row.usedBytes,row.availableBytes,row.capacityBytes].every(bytes)||
        (row.freeInodes!=null&&!bytes(row.freeInodes)) || row.availableBytes>row.capacityBytes || row.sampledAt>now || now-row.sampledAt>p.staleMs))reason='sample-unavailable';
    if(!reason && previous && (previous.identity!==row.identity || previous.device!==row.device))reason='mount-changed';
    if(reason){d.reason=reason;d.history=[];d.healthySince=null;this.emit('sample',role);return;}
    if(!previous||row.sampledAt<previous.sampledAt||row.sampledAt-previous.sampledAt>p.staleMs){d.history=[];d.healthySince=null;}
    d.last=row;d.reason=null;
    // A settled command can be removed only by a probe started AFTER its
    // acknowledgement (or verified native exit). Older in-flight results cannot
    // reconcile it. Queue reservations are never consumed by unrelated growth.
    // Only the single writer can extend the active WAL. Image growth can
    // also be a checkpoint. Never assign a directory delta to an archive job.
    // Generic single-writer plans without a breakdown own the measured image.
    const writers=[...this.tickets.values()].filter(t=>t.running&&t.plan.writes&&t.plan.peaks[role]>0);
    if(role==='SSD'&&writers.length===1){
      const [writer]=writers;
      if(!writer.settled&&generation>writer.after[role]){
        const field=writer.plan.walBytes==null?'usedBytes':'walBytes';
        const start=writer.baseline[role];
        if(bytes(start)&&bytes(row[field])){
          const credit=Math.min(writer.plan.walBytes??writer.plan.peaks[role],Math.max(0,row[field]-start));
          writer.left[role]=writer.plan.peaks[role]-credit;
        }
      }
    }else if(writers.length>1){
      // Overlap (including a lost ACK) makes ownership ambiguous until
      // the next batch. Bound the hold by the original peak.
      for(const t of writers)if(!t.settled){
        t.baseline[role]=null;
        t.left[role]=t.plan.peaks[role];
      }
    }
    for(const [id,ticket] of this.tickets){
      if(!ticket.settled||!Object.hasOwn(ticket.left,role)||generation<=ticket.after[role])continue;
      delete ticket.left[role];
      if(!Object.keys(ticket.left).length)this.tickets.delete(id);
    }
    const percent=100*row.usedBytes/p[role].quotaBytes;
    const level=percent>=p.pausePercent?90:percent>=p.warningPercent?75:0;
    if(level>d.level)this.emit('warning',{role,level});
    d.level=level;
    if(d.failed){
      if(generation<=d.failedAt || this.sampleError(role) || !this.free(role))d.healthySince=null;
      else d.healthySince??=row.sampledAt;
      if(d.healthySince!=null&&row.sampledAt-d.healthySince>=this.recoveryMs)d.failed=false;
    }
    if(!d.history.length || row.sampledAt-d.history.at(-1).sampledAt>=60000){
      d.history.push(row);if(d.history.length>61)d.history.shift();
    }
    this.emit('sample',role);
  }
  free(role,except){
    const d=this.disks[role],r=d.last,p=this.policy[role];
    if(!r)return 0;
    let pending=0;
    for(const [id,t] of this.tickets)if(id!==except)pending+=t.left[role]||0;
    return marginBytes(p.quotaBytes,r.usedBytes,r.availableBytes,p.floorBytes,pending);
  }
  sampleError(role){
    const d=this.disks[role],r=d.last,ssd=this.disks.SSD.last;
    const ageMs=r?this.now()-r.sampledAt:null;
    return d.reason || (!r?'sample-unavailable':
      ageMs<0||ageMs>this.policy.staleMs?'sample-stale':
      (role==='HDD'||role==='LAB') && (!ssd || this.disks.SSD.reason || ssd.sampledAt>this.now() || this.now()-ssd.sampledAt>this.policy.staleMs ||
        ssd.device===r.device || (ssd.dev!=null && ssd.dev===r.dev))?'wrong-mount':
      !r.writable?'read-only':r.freeInodes===0?'inodes':null);
  }
  status(role){
    const d=this.disks[role],r=d.last,p=this.policy[role];
    const ageMs=r?this.now()-r.sampledAt:null;
    const reason=this.sampleError(role)||(d.failed?'write-failed':null);
    const quotaPaused=d.level===90;
    const margin=reason?0:this.free(role);
    const low=role==='SSD'&&margin<this.policy.batchBytes*2+this.policy.scratchBytes+this.policy.recoveryBytes;
    const first=d.history[0],elapsed=r&&first?r.sampledAt-first.sampledAt:0;
    const rate=!reason&&d.history.length>=6&&elapsed>=300000?(r.usedBytes-first.usedBytes)*1000/elapsed:null;
    const pending=[...this.tickets.values()].reduce((s,t)=>s+(t.left[role]||0),0);
    return {role,simulated:this.simulated,valid:!reason,quotaPaused,recoveringSince:d.failed?d.healthySince:null,reason:reason||(margin===0?'no-margin':quotaPaused?'quota-pause':low?'insufficient-space':null),
      type:r?.type??null,deviceQueue:r?.deviceQueue??null,sampledAt:r?.sampledAt??null,ageMs,probeMs:r?.durationMs??null,quotaBytes:p.quotaBytes,
      floorBytes:p.floorBytes,usedBytes:r?.usedBytes??null,logicalBytes:r?.logicalBytes??null,
      allocatedBytes:r?.allocatedBytes??null,walBytes:r?.walBytes??null,freeInodes:r?.freeInodes??null,
      capacityBytes:r?.capacityBytes??null,availableBytes:r?.availableBytes??null,marginBytes:margin,
      pendingBytes:pending,lastPeakBytes:d.lastPeak??null,archiveNeeded:d.level>=75,paused:!!reason||!margin||quotaPaused||low,
      growthBytesPerSecond:rate,secondsToLimit:rate>0?Math.floor(margin/rate):null};
  }
  snapshot(){
    return {SSD:this.status('SSD'),HDD:this.status('HDD'),...(this.disks.LAB?{LAB:this.status('LAB')}:{}),deferred:this.deferred,lastDeferred:this.lastDeferred??null,
      recoveryMs:this.recoveryMs,warningPercent:this.policy.warningPercent,pausePercent:this.policy.pausePercent};
  }
  reject(reason,role,started){
    this.deferred++;this.lastDeferred={role,reason,at:this.now()};
    throw diskError(reason,!started);
  }
  check(plan,id,started=false){
    if(!plan?.peaks || !Object.keys(plan.peaks).length)throw TypeError('Missing volume plan');
    for(const [role,amount] of Object.entries(plan.peaks)){
      if(!Object.hasOwn(this.disks,role)||!bytes(amount))throw TypeError('Invalid peak');
      const disk=this.status(role);
      this.disks[role].lastPeak=amount;
      if(!disk.valid)this.reject(disk.reason,role,started);
      if(amount&&plan.optional&&disk.quotaPaused)this.reject('quota-pause',role,started);
      if(amount>this.free(role,id))this.reject('insufficient-space',role,started);
    }
  }
  reserve(id,plan){
    if(this.tickets.has(id))throw TypeError('Duplicate reservation');
    this.check(plan);
    this.tickets.set(id,{plan,left:{...plan.peaks},after:{}});
  }
  dispatch(id){
    const t=this.tickets.get(id);
    if(!t||t.settled)throw diskError('sample-unavailable',false);
    this.check(t.plan,id,t.running);
    t.left={...t.plan.peaks};
    t.running=true;
    t.baseline={};
    for(const role of Object.keys(t.left)){
      const d=this.disks[role];
      t.after[role]=d.version;
      t.baseline[role]=t.plan.walBytes==null?d.last.usedBytes:d.last.walBytes;
    }
  }
  checkRunning(id){
    const t=this.tickets.get(id);
    if(!t?.running||t.settled)throw diskError('sample-unavailable',false);
    this.check({...t.plan,peaks:t.left},id,true);
  }
  async boundary(id){
    const t=this.tickets.get(id);
    if(!t?.running||t.settled)throw diskError('sample-unavailable',false);
    await Promise.all(Object.keys(t.left).map(role=>this.refresh(role)));
    if(t.settled)throw diskError('sample-unavailable',false);
    this.dispatch(id);
  }
  finish(id,code){
    const t=this.tickets.get(id);
    if(!t||t.settled)return;
    const failed=['ENOSPC','SQLITE_FULL','SQLITE_IOERR_WRITE'].includes(code);
    if(!t.running||(!t.plan.writes&&!failed)){this.tickets.delete(id);return;}
    t.settled=true;
    for(const role of Object.keys(t.left)){
      const d=this.disks[role];
      if(failed&&t.plan.peaks[role]){d.failed=true;d.failedAt=d.version;d.healthySince=null;}
      t.after[role]=d.version;
    }
    // Coalesce bursts. If the sampler was already running, a later fresh
    // observation will reconcile the remainder. Never release on a timer.
    if(!this.reconcile)this.reconcile=setTimeout(()=>{
      this.reconcile=null;
      for(const role of Object.keys(this.disks))if([...this.tickets.values()].some(t=>t.settled&&role in t.left))void this.refresh(role);
    },25).unref();
  }
}
