import test from 'node:test';
import assert from 'node:assert/strict';
import {admittedMaintenance} from '../storage/maintenanceAdmission.js';
import {checkStorageVolume} from '../storage/legacyBackup.js';
import {mkdtempSync,rmSync,writeFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';
import {StorageManager} from '../storage/StorageManager.js';
import {VolumeBudget} from '../storage/volumeBudget.js';
import {ResourceAdmission,pressureAllows} from '../storage/resourceAdmission.js';
import {storageOperationContract} from '../contracts/storageOperations.js';
import {getHealth} from '../controllers/healthController.js';
import {nativeTask} from '../storage/resourceWork.js';
import {spawn} from 'node:child_process';

const healthy={availableBytes:5*2**30,ioFull:0,memoryFull:0,cpuSome:2,ioWait:.2};
const refused={code:'STORAGE_RESOURCE_PRESSURE',notExecuted:true};
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'ogid-resource-integration-'));
  const databasePath=join(dir,'fixture.sqlite');
  let manager,disk;
  const start=async()=>{
    const pressure=new ResourceAdmission({enabled:true});pressure.observe(healthy);
    disk={availableBytes:30*2**30};
    const volumes=new VolumeBudget({simulated:true,policy:{...RUNTIME_POLICY.storage.volumeBudget,archiveMount:join(dir,'absent')},probes:{
      SSD:{read:()=>({identity:'internal',dev:statSync(dir).dev,sampledAt:Date.now(),device:'one',usedBytes:4*2**20,capacityBytes:60*2**30,writable:true,...disk})},
      HDD:{read:()=>({reason:'wrong-mount'})}
    }});
    manager=new StorageManager({enabled:true,businessEnabled:true,volumeControlEnabled:true,resourcePressureEnabled:true,
      databasePath,localDemo:true,pressure,volumes,isolateAnalysis:false});
    await manager.start();
    assert.equal(manager.getStatus().resourcePressure.enabled,true);
    return manager;
  };
  t.after(async()=>{await manager?.close();rmSync(dir,{recursive:true,force:true});});
  return {start,dir,databasePath,async update(patch){Object.assign(disk,patch);await manager.volumes.refresh('SSD');}};
}

test('absent archive, exhausted SSD and critical PSI preserve revisions, cursor and replay across real reopen',async t=>{
  const f=fixture(t);
  let manager=await f.start();
  assert.equal(manager.getStatus().volumes.HDD.valid,false);
  const items=await manager.request('demo.seed');
  assert.equal(items.length,12);assert.equal(items.filter(v=>v.synthetic&&v.revision===2).length,1);
  const jobId='case-1';
  await manager.request('continuation.admit',{jobId,scope:'news',phase:'ingestion',input:{index:0}});
  const receipt={...await manager.request('continuation.claim',{jobId,owner:'only'}),transitionId:'test',complete:true,phase:'done'};
  await f.update({availableBytes:20*2**30+1});
  await assert.rejects(manager.request('continuation.advance',receipt),refused);
  assert.equal((await manager.request('continuation.get',{jobId})).cursor,0);
  assert.deepEqual(await manager.request('demo.news'),items);
  await f.update({availableBytes:30*2**30});
  manager.pressure.observe({...healthy,ioFull:52});
  await assert.rejects(manager.request('rss.fetch'),refused);
  await assert.rejects(manager.request('storage.verify'),refused);
  assert.deepEqual(await manager.request('demo.news'),items);
  assert.equal((await manager.request('continuation.advance',receipt)).cursor,1);
  await manager.close();
  manager=await f.start();
  assert.equal((await manager.request('continuation.advance',receipt)).replayed,true);
  assert.deepEqual(await manager.request('demo.news'),items);
  assert.equal((await manager.request('storage.status')).synchronous,2);
  assert.equal((await manager.request('storage.verify')).integrity[0].integrity_check,'ok');
  assert.equal(manager.volumes.tickets.size,0);
});

test('queued maintenance is checked on dispatch and native cancellation holds heavy slot until exit',async t=>{
  const f=fixture(t),m=await f.start();
  m.pressure.acquire('prior');
  const pending=m.request('storage.verify');
  await delay(15);
  await f.update({availableBytes:1});
  m.pressure.release('prior');
  await assert.rejects(pending,refused);
  assert.equal(m.volumes.tickets.size,0);
  await f.update({availableBytes:30*2**30});
  const controller=new AbortController();
  const reading=m.request('storage.verify',{}, {signal:controller.signal});
  for(let i=0;i<80&&!m.nativeReads.size;i++)await delay(2);
  assert.equal(m.nativeReads.size,1);
  assert.equal(m.getStatus().oldestReader.pages,null);
  controller.abort(Object.assign(Error('stop'),{code:'CANCELLED'}));
  assert.equal(m.pressure.status().heavyActive,1);
  await assert.rejects(reading,{code:'CANCELLED'});
  assert.equal(m.pressure.status().heavyActive,0);
  assert.equal(m.nativeReads.size,0);
  assert.equal(m.state,'ready');
});
test('native read deadline really reaps the stalled child',async()=>{
  let child;
  await assert.rejects(nativeTask({},{timeoutMs:75,spawn:(_file,_args,options)=>{
    child=spawn(process.execPath,['-e','Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000)'],options);
    return child;
  }}),{code:'STORAGE_READ_TIMEOUT'});
  assert.equal(child.signalCode,'SIGKILL');
  assert.equal(child.connected,false);
});
test('only explicit bounded reads bypass pressure, public health has no administrative telemetry',async t=>{
  const status={state:'degraded',critical:true};
  assert.equal(pressureAllows(status,'read'),false);
  for(const [op,input] of [['storage.verify',{}],['domain.call',{service:'news',method:'getHistory'}],['runtime.load',{kind:'awareness'}],['storage.import',{}]]){
    assert.equal(pressureAllows(status,storageOperationContract(op,input).resourceClass),false);
  }
  const f=fixture(t),m=await f.start();
  const get=(local)=>{
    let result,calls=0;
    getHealth({socket:{remoteAddress:local?'127.0.0.1':'198.51.100.40'},headers:{}},{
      setHeader(){},app:{locals:{storageManager:{getStatus(){calls++;return m.getStatus();}},config:{}}},json:r=>{result=r.data;}
    });
    assert.equal(calls,1);return result;
  };
  const pub=get(false),admin=get(true);
  assert.equal(pub.storage.volumes,undefined);assert.equal(pub.server.pid,undefined);
  assert.equal(admin.storage.volumes.SSD.simulated,true);
  assert.equal(admin.storage.volumes.HDD.reason,'wrong-mount');
  for(const result of [pub,admin])assert(!JSON.stringify(result).includes(m.options.databasePath));
});

test('enabled storage imports a bounded fixture, verifies off writer and budgets copies on both devices',async t=>{
  const f=fixture(t),m=await f.start();
  m.deferEventIndex();
  await m.request('domain.configure',{instruments:[],rootDir:f.dir,researchSources:[],signalPolicy:{},news:{providers:[]},rss:{rssFeeds:[]}});
  const news=join(f.dir,'empty.json');
  writeFileSync(news,JSON.stringify({schemaVersion:'news-archive-v1',articles:[]}));
  const result=await m.request('storage.import',{paths:{news}});
  assert.equal(result.integrity[0].integrity_check,'ok');
  assert.equal(result.results[0].articles,0);
  assert.equal((await m.request('storage.import',{paths:{news}})).replayed,true);
  await assert.rejects(admittedMaintenance('file.copy',f.databasePath,{destination:join(f.dir,'absent','ogid/radar/fixture.sqlite')},m),{code:'STORAGE_RESOURCE_PRESSURE'});
  const copy=join(f.dir,'capture.sqlite');
  const output=await admittedMaintenance('file.copy',f.databasePath,{destination:copy,capture:true},m);
  assert.equal(output.verified,false);
  assert.equal(output.destination,copy);
  assert.equal((await admittedMaintenance('file.check',copy,{unit:'integrity'},m)).results[0].complete,true);
  const inspected=await admittedMaintenance('file.inspect',copy,{full:true},m);
  assert.equal(inspected.researchBytesSampled,true);
  assert.equal(inspected.databaseBytes,statSync(copy).size);
  const history=await m.request('domain.call',{service:'news',method:'getHistory',args:[{}]});
  assert.ok(history);
  assert.equal(m.nativeReads.size,0);
});

test('preflight never creates a missing destination and full inspection obeys pressure and cancellation',async t=>{
  const f=fixture(t),m=await f.start();
  const missing=join(f.dir,'missing');
  await checkStorageVolume(join(missing,'fixture.sqlite'));
  assert.equal(statSync(missing,{throwIfNoEntry:false}),undefined);
  await assert.rejects(checkStorageVolume('/srv/bitcoin/ogid/blocked.sqlite'),{code:'STORAGE_VOLUME_UNAVAILABLE'});
  const abort=new AbortController();
  abort.abort();
  await assert.rejects(admittedMaintenance('file.inspect',f.databasePath,{full:true},m,{signal:abort.signal}),{name:'AbortError'});
  m.pressure.observe({...healthy,ioFull:52});
  await assert.rejects(admittedMaintenance('file.inspect',f.databasePath,{full:true},m),refused);
  assert.equal(m.pressure.status().heavyActive,0);
});

test('valid SSD sample can cancel a running reader while preserving writer budget and local reads',async t=>{
  const f=fixture(t),m=await f.start();
  const items=await m.request('demo.seed');
  await f.update({availableBytes:20*2**30+80*2**20});
  const read=m.request('storage.verify');
  const refusedRead=assert.rejects(read,{...refused,notExecuted:false,reason:'insufficient-space'});
  for(let i=0;i<100&&!m.nativeReads.size;i++)await delay(2);
  assert.equal(m.nativeReads.size,1);
  m.volumes.reserve('writer',{peaks:{SSD:32*2**20},writes:true,walBytes:0});
  m.volumes.dispatch('writer');
  await f.update({availableBytes:20*2**30+64*2**20,usedBytes:20*2**20});
  assert.equal(m.volumes.status('SSD').valid,true);
  assert.equal(m.pressure.status().heavyActive,1);
  assert.equal(m.volumes.status('SSD').pendingBytes,72*2**20);
  await refusedRead;
  assert.equal(m.nativeReads.size,0);
  assert.equal(m.volumes.status('SSD').pendingBytes,32*2**20);
  m.volumes.finish('writer','STORAGE_OUTCOME_UNKNOWN');
  await f.update({availableBytes:30*2**30});
  assert.equal(m.volumes.tickets.size,0);
  assert.deepEqual(await m.request('demo.news'),items);
  assert.equal((await m.request('storage.status')).synchronous,2);
});

test('native maintenance loses margin after dispatch and releases the slot only after exit',async t=>{
  const f=fixture(t),m=await f.start();
  const task=admittedMaintenance('file.inspect',f.databasePath,{full:true},m);
  const stopped=assert.rejects(task,{...refused,notExecuted:false,reason:'insufficient-space'});
  for(let i=0;i<100&&!m.volumes.tickets.size;i++)await delay(2);
  assert.equal(m.volumes.status('SSD').pendingBytes,40*2**20);
  await f.update({availableBytes:20*2**30+39*2**20});
  assert.equal(m.volumes.status('SSD').valid,true);
  assert.equal(m.pressure.status().heavyActive,1);
  await stopped;
  assert.equal(m.pressure.status().heavyActive,0);
  await assert.rejects(admittedMaintenance('file.inspect',f.databasePath,{},m),refused);
});

test('interrupted copy reports uncertain effects and reconciles on a later probe',async t=>{
  const f=fixture(t),m=await f.start();
  const copy=join(f.dir,'candidate.sqlite');
  const job=admittedMaintenance('file.copy',f.databasePath,{destination:copy,capture:true},m);
  const stopped=assert.rejects(job,{code:'STORAGE_OUTCOME_UNKNOWN',causeCode:'STORAGE_RESOURCE_PRESSURE',notExecuted:false});
  for(let i=0;i<500&&!m.volumes.tickets.size;i++)await delay(2);
  assert.equal(m.volumes.tickets.size,1);
  await f.update({availableBytes:20*2**30+1});
  assert.equal(m.pressure.status().heavyActive,1);
  await stopped;
  assert.equal(m.pressure.status().heavyActive,0);
  assert.ok(m.volumes.status('SSD').pendingBytes>0);
  await f.update({availableBytes:30*2**30});
  assert.equal(m.volumes.tickets.size,0);
});
