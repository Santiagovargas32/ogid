import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';
import {VolumeBudget,marginBytes} from '../storage/volumeBudget.js';
import {effectiveMount,sampleVolume} from '../storage/volumeSample.js';
import {capacityScenario} from '../storage/capacityScenario.js';
import {resourceCards} from '../../frontend/js/resourceView.js';
import {healthDiagnostics} from '../services/healthDiagnostics.js';
import {ResourceAdmission} from '../storage/resourceAdmission.js';

const policy={...RUNTIME_POLICY.storage.volumeBudget,probeTimeoutMs:15,
  batchBytes:10,scratchBytes:10,recoveryBytes:10,SSD:{quotaBytes:1000,floorBytes:100,intervalMs:60000},HDD:{quotaBytes:1000,floorBytes:100,intervalMs:60000}};
function fixture(probes){
  let time=100000;
  const gate=new VolumeBudget({policy,now:()=>time,simulated:true,probes});
  const sample=(role,usedBytes=0,extra={})=>({identity:role,device:role,writable:true,sampledAt:time,capacityBytes:5000,availableBytes:3000,usedBytes,...extra});
  const observe=(...args)=>gate.observe(args[0],sample(...args));
  observe('SSD');observe('HDD');
  return {gate,sample,observe,advance:n=>{time+=n;}};
}
const plan=(SSD,HDD)=>({peaks:HDD==null?{SSD}:{SSD,HDD},writes:true,optional:true});
const denied={code:'STORAGE_RESOURCE_PRESSURE',notExecuted:true};
test('margin, floor, stale and invalid telemetry fail closed before 75%',()=>{
  assert.equal(marginBytes(1000,25,120,100,10),10);
  assert.equal(marginBytes(1000,0,Infinity,100),0);
  const {gate,observe,advance}=fixture();
  observe('SSD',50,{availableBytes:110});
  assert.throws(()=>gate.reserve('a',plan(11)),denied);
  gate.reserve('a',plan(10));gate.finish('a');
  advance(10000);gate.check(plan(1));
  advance(1);assert.throws(()=>gate.check(plan(1)),denied);
  assert.equal(gate.status('SSD').reason,'sample-stale');
  observe('SSD',NaN);assert.throws(()=>gate.check(plan(1)),denied);
});
test('warn once per transition and pause optional growth at 90 percent',()=>{
  const {gate,observe}=fixture(),levels=[];
  gate.on('warning',v=>levels.push(v.level));
  for(const used of [749,750,751,899,900,901,749,750]){
    observe('SSD',used);
    assert.equal(gate.status('SSD').archiveNeeded,used>=750);
    if(used>=900)assert.throws(()=>gate.check(plan(1)),denied);
    else gate.check(plan(1));
  }
  assert.deepEqual(levels,[75,90,75]);
});
test('atomic reservations, competing work, dispatch and reconciliation after uncertain effects',async()=>{
  const {gate,observe}=fixture();
  assert.throws(()=>gate.reserve('x',plan(200,1001)),denied);
  assert.equal(gate.free('SSD'),1000);
  const results=await Promise.allSettled(['a','b'].map(async id=>gate.reserve(id,plan(600,300))));
  assert.deepEqual(results.map(r=>r.status),['fulfilled','rejected']);
  observe('HDD',100,{availableBytes:250});
  assert.throws(()=>gate.dispatch('a'),denied);
  observe('HDD');gate.dispatch('a');observe('SSD',200);
  assert.equal(gate.status('SSD').pendingBytes,400);
  assert.equal(gate.free('SSD'),400);
  gate.finish('a','STORAGE_OUTCOME_UNKNOWN');
  assert.equal(gate.free('SSD'),400);
  gate.observe('SSD',gate.disks.SSD.last,gate.disks.SSD.version);
  assert.equal(gate.free('SSD'),400);
  observe('SSD',250);observe('HDD',100);
  assert.equal(gate.free('SSD'),750);assert.equal(gate.tickets.size,0);
  await gate.close();
});
test('read-only, missing, replaced or shared archive does not consume local headroom',()=>{
  const {gate,observe}=fixture();
  observe('SSD',0,{dev:55});
  for(const extra of [{writable:false},{device:'SSD'},{device:'alias',dev:55},{identity:'new'},{reason:'wrong-mount'},{freeInodes:0}]){
    observe('HDD',0,extra);
    assert.throws(()=>gate.check(plan(1,1)),denied);gate.check(plan(1));
  }
  observe('HDD');gate.check(plan(1,1));
});
test('blocked HDD stays single flight and does not stop the SSD sampler',async()=>{
  let reads=0,release;
  const {gate,sample}=fixture({SSD:{read:()=>sample('SSD',10)},HDD:{read:()=>{reads++;return new Promise(r=>{release=r;});}}});
  try{
    await gate.start();
    await Promise.all([gate.refresh('HDD'),gate.refresh('HDD')]);await gate.refresh('HDD');
    assert.equal(reads,1);assert.equal(gate.status('HDD').reason,'probe-timeout');
    assert.equal(gate.status('SSD').usedBytes,10);gate.check(plan(10));
    release(sample('HDD'));await delay(1);
    assert.equal(gate.status('HDD').reason,'probe-timeout');
    gate.disks.HDD.probe.read=()=>sample('HDD');
    await gate.refresh('HDD');gate.check(plan(1,1));
  }finally{await gate.close();}
});
test('ENOSPC preserves the write fence through a healthy recovery interval',async()=>{
  const {gate,observe,advance}=fixture();
  gate.reserve('a',plan(10));gate.dispatch('a');gate.finish('a','ENOSPC');
  for(let n=0;n<30;n++){observe('SSD');assert.throws(()=>gate.check(plan(1)),denied);advance(1000);}
  observe('SSD');gate.check(plan(1));await gate.close();
});
test('mount IDs, component boundaries, nested writable bind over ro parent and symlinks',()=>{
  const text=['1 0 0:1 / / rw - ext4 /dev/x rw','2 1 0:2 /home /home ro - btrfs /dev/y rw',
    '3 2 0:2 /home/work /home/work rw - btrfs /dev/y rw','4 3 0:2 /x /home/work/sub ro - btrfs /dev/y rw'].join('\n');
  assert.equal(effectiveMount(text,'/home/work/repo','3').writable,true);
  assert.equal(effectiveMount(text,'/home/work2').writable,false);
  assert.equal(effectiveMount(text,'/home/work/sub/db').writable,false);
  assert.throws(()=>effectiveMount(text,'/home/work/db','2'));
  const dir=mkdtempSync(join(tmpdir(),'ogid-volume-'));
  try{
    const databasePath=join(dir,'fixture');
    writeFileSync(databasePath,'123');writeFileSync(databasePath+'-wal','12');
    const s=sampleVolume({role:'SSD',databasePath});
    assert.equal(s.logicalBytes,5);assert.equal(s.walBytes,2);assert.ok(s.capacityBytes>=s.availableBytes);
    symlinkSync(dir,join(dir,'link'));
    assert.throws(()=>sampleVolume({role:'SSD',databasePath:join(dir,'link','db')}),{reason:'symlink'});
    assert.throws(()=>sampleVolume({role:'HDD',mount:dir,directory:'unmounted'}),{reason:'wrong-mount'});
  }finally{rmSync(dir,{recursive:true});}
});
test('30 day retention counts overlapping weekly, daily, incoming, migration and restore cuts once',()=>{
  for(const [options,ssd,hdd,n,a,b] of [[{},3524,30784,6,0,0],[{coincident:true},3524,30784,6,0,0],
    [{weekEnd:5,dailyMiB:112},4004,37760,7,0,0],[{dailyMiB:144,archiveMiB:16384},4964,49056,6,868,8096]]){
    const r=capacityScenario(options);
    assert.deepEqual([r.SSD.peakMiB,r.HDD.peakMiB,r.generations,r.SSD.deficitMiB,r.HDD.deficitMiB],[ssd,hdd,n,a,b]);
  }
  assert.equal(capacityScenario({changes:[],preMigration:false}).generations,0);
});
test('Estado separates operational degradation from quality and withholds premature forecasts',()=>{
  const {gate,observe,advance}=fixture();
  const storage=()=>({state:'ready',volumes:gate.snapshot()});
  const health=()=>healthDiagnostics({storageManager:{getStatus:storage}});
  const quality=health().quality;
  assert.equal(gate.status('SSD').growthBytesPerSecond,null);
  for(let i=1;i<=5;i++){advance(60000);observe('SSD',i);}
  advance(10001);
  assert.match(JSON.stringify(resourceCards(storage())),/medición caducada/);
  assert.equal(health().operational.status,'degraded');assert.deepEqual(health().quality,quality);
  for(let i=0;i<=300;i++){observe('SSD',i);observe('HDD');advance(1000);}
  assert.equal(gate.status('SSD').growthBytesPerSecond,1);
  assert.equal(health().operational.status,'ok');
  for(const [state,critical,label] of [['normal',false,'normal'],['degraded',false,'degradada'],['degraded',true,'crítica'],['recovering',false,'recuperando']]){
    assert.match(JSON.stringify(resourceCards({...storage(),resourcePressure:{state,critical}})),new RegExp(label));
  }
});
test('first three recovered intervals admit only one new heavy producer each',()=>{
  let t=100000;
  const gate=new ResourceAdmission({enabled:true,now:()=>t});
  const sample={availableBytes:4*2**30,ioFull:0,memoryFull:0};
  gate.observe(sample);gate.observe({...sample,ioFull:50});
  for(let i=0;i<=30;i++){t+=1000;gate.observe(sample);}
  assert.equal(gate.status().state,'normal');
  gate.dispatch('acquisition');assert.throws(()=>gate.dispatch('heavy'),denied);
  t+=1000;gate.dispatch('heavy');
});
