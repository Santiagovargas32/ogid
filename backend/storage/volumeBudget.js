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
        row.availableBytes>row.capacityBytes || row.sampledAt>now || now-row.sampledAt>p.staleMs))reason='sample-unavailable';
    if(!reason && previous && (previous.identity!==row.identity || previous.device!==row.device))reason='mount-changed';
    if(reason){d.reason=reason;d.history=[];d.healthySince=null;this.emit('sample',role);return;}
    if(!previous||row.sampledAt-previous.sampledAt>p.staleMs){d.history=[];d.healthySince=null;}
    d.last=row;d.reason=null;
    // A settled command can be removed only by a probe started AFTER its
    // acknowledgement (or verified native exit). Older in-flight results cannot
    // reconcile it. Queue reservations are never consumed by unrelated growth.
    let growth=Math.max(0,row.usedBytes-(previous?.usedBytes??row.usedBytes));
    // Growth covered by an acknowledged command cannot also pay down
    // another live command's outstanding reservation.
    for(const ticket of this.tickets.values()){
      if(ticket.settled&&ticket.left[role])growth=Math.max(0,growth-ticket.left[role]);
    }
    for(const [id,ticket] of this.tickets){
      if(!Object.hasOwn(ticket.left,role)||generation<=ticket.after[role])continue;
      if(ticket.settled){
        delete ticket.left[role];
        if(!Object.keys(ticket.left).length)this.tickets.delete(id);
      }else if(ticket.running && growth){
        const delta=Math.min(growth,ticket.left[role]);
        ticket.left[role]-=delta;growth-=delta;
      }
    }
    const percent=100*row.usedBytes/p[role].quotaBytes;
    const level=percent>=p.pausePercent?90:percent>=p.warningPercent?75:0;
    if(level>d.level)this.emit('warning',{role,level});
    d.level=level;
    if(d.failed){
      if(!row.writable || !this.free(role))d.healthySince=null;
      else d.healthySince??=now;
      if(d.healthySince!=null&&now-d.healthySince>=this.recoveryMs)d.failed=false;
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
  status(role){
    const d=this.disks[role],r=d.last,p=this.policy[role],ssd=this.disks.SSD.last;
    const ageMs=r?this.now()-r.sampledAt:null;
    const reason=d.reason || (!r?'sample-unavailable':
      ageMs<0||ageMs>this.policy.staleMs?'sample-stale':
      role==='HDD' && (!ssd || this.disks.SSD.reason || this.now()-ssd.sampledAt>this.policy.staleMs ||
        ssd.device===r.device || (ssd.dev!=null && ssd.dev===r.dev))?'wrong-mount':
      !r.writable?'read-only':r.freeInodes===0?'inodes':
      d.failed?'write-failed':null);
    const margin=reason?0:this.free(role);
    const low=role==='SSD'&&margin<this.policy.batchBytes*2+this.policy.scratchBytes+this.policy.recoveryBytes;
    const first=d.history[0],elapsed=r&&first?r.sampledAt-first.sampledAt:0;
    const rate=!reason&&d.history.length>=6&&elapsed>=300000?(r.usedBytes-first.usedBytes)*1000/elapsed:null;
    const pending=[...this.tickets.values()].reduce((s,t)=>s+(t.left[role]||0),0);
    return {role,simulated:this.simulated,valid:!reason,reason:reason||(margin===0?'no-margin':d.level===90?'quota-pause':low?'insufficient-space':null),
      type:r?.type??null,deviceQueue:r?.deviceQueue??null,sampledAt:r?.sampledAt??null,ageMs,probeMs:r?.durationMs??null,quotaBytes:p.quotaBytes,
      floorBytes:p.floorBytes,usedBytes:r?.usedBytes??null,logicalBytes:r?.logicalBytes??null,
      allocatedBytes:r?.allocatedBytes??null,walBytes:r?.walBytes??null,freeInodes:r?.freeInodes??null,
      capacityBytes:r?.capacityBytes??null,availableBytes:r?.availableBytes??null,marginBytes:margin,
      pendingBytes:pending,lastPeakBytes:d.lastPeak??null,archiveNeeded:d.level>=75,paused:!!reason||!margin||d.level===90||low,
      growthBytesPerSecond:rate,secondsToLimit:rate>0?Math.floor(margin/rate):null};
  }
  snapshot(){
    return {SSD:this.status('SSD'),HDD:this.status('HDD'),deferred:this.deferred,lastDeferred:this.lastDeferred??null,
      recoveryMs:this.recoveryMs,warningPercent:this.policy.warningPercent,pausePercent:this.policy.pausePercent};
  }
  reject(reason,role,started){
    this.deferred++;this.lastDeferred={role,reason,at:this.now()};
    throw diskError(reason,!started);
  }
  check(plan,id,started=false){
    if(!plan?.peaks || !Object.keys(plan.peaks).length)throw TypeError('Missing volume plan');
    for(const [role,amount] of Object.entries(plan.peaks)){
      if(!roles.includes(role)||!bytes(amount))throw TypeError('Invalid peak');
      const disk=this.status(role);
      this.disks[role].lastPeak=amount;
      if(!disk.valid || (amount&&plan.optional&&disk.reason==='quota-pause'))this.reject(disk.reason,role,started);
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
    this.check(t.plan,id,t.running);
    t.left={...t.plan.peaks};
    t.running=true;
    for(const role of Object.keys(t.left))t.after[role]=this.disks[role].version;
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
    if(!t)return;
    if(!t.running||!t.plan.writes){this.tickets.delete(id);return;}
    t.settled=true;
    for(const role of Object.keys(t.left)){
      const d=this.disks[role];
      if(['ENOSPC','SQLITE_FULL','SQLITE_IOERR_WRITE'].includes(code)){d.failed=true;d.healthySince=null;}
      t.after[role]=d.version;
    }
    // Coalesce bursts. If the sampler was already running, a later fresh
    // observation will reconcile the remainder. Never release on a timer.
    if(!this.reconcile)this.reconcile=setTimeout(()=>{
      this.reconcile=null;
      for(const role of roles)if([...this.tickets.values()].some(t=>t.settled&&role in t.left))void this.refresh(role);
    },25).unref();
  }
}
