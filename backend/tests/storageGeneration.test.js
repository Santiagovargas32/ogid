// Lab only. No configured paths, scheduler, production writer or rotation. The
// native child sees the actual temp device. Only the budget sees two devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import pkg from '../package.json' with {type:'json'};
import {migrate} from '../storage/migrate.js';
import {demoNews} from '../storage/demoNews.js';
import {CycleContinuations} from '../storage/cycleContinuations.js';
import {SqlNewsArchive} from '../storage/sqlNewsArchive.js';
import {VolumeBudget,diskError} from '../storage/volumeBudget.js';
import {ResourceAdmission} from '../storage/resourceAdmission.js';
import {admittedMaintenance} from '../storage/maintenanceAdmission.js';
import {nativeTask} from '../storage/resourceWork.js';
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';

const MiB=2**20,GiB=2**30,manifestLimit=65536;
const healthy={availableBytes:5*GiB,ioFull:0,memoryFull:0};
const jobId='lab-news';
const refused={code:'STORAGE_RESOURCE_PRESSURE',notExecuted:true};
const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false});
const digest=data=>createHash('sha256').update(data).digest('hex');
const sync=file=>{
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
};

function queryCut(db){
  const archive=new SqlNewsArchive(db,{analysisOnly:true});
  try{
    const rows=demoNews(db,'demo.news');
    const aliases=db.prepare('SELECT * FROM article_aliases ORDER BY alias,article_id').all();
    const revisions=db.prepare('SELECT * FROM article_revisions ORDER BY article_id,revision').all();
    const origins=db.prepare('SELECT * FROM article_sources ORDER BY article_id,source_id').all();
    const job=new CycleContinuations(db).get({jobId});
    for(const {alias,article_id} of aliases)assert.equal(archive.getItem(alias).article.id,article_id);
    return {cursor:job.cursor,receipt:job.lastTransition,publications:rows.length,revisions:revisions.length,
      aliases:aliases.length,projection:digest(JSON.stringify([rows,aliases,revisions,origins,job]))};
  }finally{archive.close();}
}
function reopen(file){
  const reader=new Database(file,{readonly:true,fileMustExist:true});
  try{return queryCut(reader);}finally{reader.close();}
}

function fixture(t){
  const parent=fs.realpathSync(tmpdir()),space=fs.statfsSync(parent);
  assert.ok(space.bavail*space.bsize>256*MiB);
  const root=fs.mkdtempSync(join(parent,'ogid-generation-'));
  const mount=join(root,'external'),directory=join(mount,'cuts'),source=join(root,'active.sqlite');
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  const owned=new Map([root,mount,directory].map(path=>[path,stat(path)]));
  const device=stat(root).dev;
  function checkDir(path){
    const s=stat(path);
    if(!s?.isDirectory()||s.dev!==device||s.ino!==owned.get(path).ino||fs.realpathSync(path)!==path)
      throw diskError('wrong-mount');
  }
  let time=Date.parse('2026-10-12T10:00:00Z');
  const now=()=>time;
  const policy={...RUNTIME_POLICY.storage.volumeBudget,archiveMount:mount,archiveDirectory:'cuts'};
  const pressure=new ResourceAdmission({now});
  const faults={SSD:{},HDD:{}};
  const db=new Database(source);
  // A flat, private fixture stays below the sampler's depth and entry limits.
  // Include all existing generations, interrupted attempts and sidecars.
  function sample(role){
    const archive=role==='HDD';
    for(const path of archive?[root,mount,directory]:[root])checkDir(path);
    const files=archive?fs.readdirSync(directory).map(name=>join(directory,name)):
      ['','-wal','-shm','-journal'].map(suffix=>source+suffix);
    let usedBytes=0;
    const seen=new Set();
    for(const file of files){
      // Allow one private SQLite staging directory and leave room for the
      // candidate, manifest, restore and their transient journals.
      if(files.length+10>256)throw diskError('inventory-limit');
      const s=stat(file);
      if(!s)continue;
      if(s.dev!==device||s.isSymbolicLink())throw diskError('wrong-mount');
      if(archive&&s.isDirectory()&&file.startsWith(directory+'/.ogid-backup-')&&!file.slice(directory.length+1).includes('/')){
        files.push(...fs.readdirSync(file).map(entry=>join(file,entry)));
        continue;
      }
      if(!s.isFile())throw diskError('invalid-file');
      if(!seen.has(s.ino))usedBytes+=Math.max(s.size,s.blocks*512);
      seen.add(s.ino);
    }
    return {device:role,identity:role,sampledAt:now(),usedBytes,writable:true,freeInodes:10000,
      capacityBytes:128*GiB,availableBytes:96*GiB-usedBytes,...faults[role]};
  }
  const volumes=new VolumeBudget({simulated:true,policy,now,probes:{
    SSD:{read:()=>sample('SSD')},HDD:{read:()=>sample('HDD')}
  }});
  const refresh=async()=>{await volumes.refresh('SSD');await volumes.refresh('HDD');};
  async function advance(seconds){
    for(let i=0;i<seconds;i++){time+=1000;pressure.observe(healthy);await refresh();}
  }
  t.after(async()=>{
    db.close();await pressure.close();await volumes.close();
    for(const path of owned.keys())checkDir(path);
    let bytes=0;
    const seen=new Set();
    function dispose(path,depth){
      assert.ok(depth<=4);
      for(const name of fs.readdirSync(path)){
        const file=join(path,name),s=stat(file);
        assert.ok(!s.isSymbolicLink()&&s.dev===device&&s.uid===owned.get(root).uid);
        if(s.isDirectory())dispose(file,depth+1);
        else{
          assert.ok(s.isFile());
          if(!seen.has(s.ino))bytes+=s.size;
          seen.add(s.ino);
          fs.unlinkSync(file);
        }
      }
      fs.rmdirSync(path);
    }
    dispose(root,0);
    t.diagnostic('Removed isolated generation files (logical bytes): '+bytes);
  });
  db.pragma('journal_mode=WAL');db.pragma('synchronous=FULL');db.pragma('wal_autocheckpoint=0');
  migrate(db);
  assert.equal(db.pragma('synchronous',{simple:true}),2);
  demoNews(db,'demo.seed');
  const jobs=new CycleContinuations(db,{now});
  jobs.admit({jobId,scope:'news',phase:'archive',input:{index:0}});
  const receipt={...jobs.claim({jobId,owner:'only'}),transitionId:'first',phase:'stored'};
  jobs.advance(receipt);
  pressure.observe(healthy);

  const file=(id,ext)=>{
    assert.match(id,/^[a-z0-9-]{1,32}$/);
    return join(directory,id+'.'+ext);
  };
  const path=id=>file(id,'sqlite'),manifest=id=>file(id,'json');
  const manager={pressure,volumes};
  const cap=policy.batchBytes;
  // No large reads. This budget is deliberately specific to the tiny fixture.
  function read(name,limit){
    const s=stat(name);
    if(!s)throw Object.assign(Error('Missing generation file'),{code:'ENOENT'});
    assert.ok(s.isFile()&&s.dev===device&&s.size<=limit&&(s.mode&0o777)===0o600);
    return fs.readFileSync(name);
  }
  const checksum=name=>digest(read(name,cap));
  const peaks={
    SSD:cap+policy.recoveryBytes+policy.scratchBytes, // extra retained WAL
    HDD:2*cap+manifestLimit+policy.recoveryBytes+policy.scratchBytes // image, restore, verification
  };

  async function exclusive(run){
    const owner=randomUUID(),abort=new AbortController();
    pressure.assert('maintenance');
    if(!pressure.acquire(owner))throw diskError('maintenance-busy');
    let failure,timer;
    function guard(){
      try{pressure.assert('maintenance');volumes.checkRunning(owner);}
      catch(error){abort.abort(error);}
    }
    const boundary=async()=>{
      await volumes.boundary(owner);
      guard();abort.signal.throwIfAborted();
      checkDir(directory);
    };
    try{
      await refresh();
      volumes.reserve(owner,{peaks,writes:true,optional:true,walBytes:0});
      pressure.dispatch('maintenance');volumes.dispatch(owner);
      pressure.on('sample',guard);volumes.on('sample',guard);
      timer=setInterval(()=>void refresh(),1000);
      const native=(job,spawn)=>nativeTask(job,{signal:abort.signal,timeoutMs:10000,spawn});
      return await run({boundary,native});
    }catch(error){failure=error.causeCode??error.code;throw error;}
    finally{
      clearInterval(timer);
      pressure.off('sample',guard);volumes.off('sample',guard);
      volumes.finish(owner,failure);
      await refresh();
      pressure.release(owner);
    }
  }

  async function proof(name,{boundary,native}){
    const checks=[];
    let first;
    for(const unit of ['integrity','foreign-keys']){
      await boundary();
      const result=await native({operation:'file.check',databasePath:name,input:{unit}});
      first??=result;
      assert.deepEqual(result.identity,first.identity);
      assert.equal(result.results[0].complete,true);
      checks.push(unit);
    }
    await boundary();
    return {schema:first.migrationVersion,checks,bytes:Number(first.identity.size),sha256:checksum(name),cut:reopen(name)};
  }

  function publish(id,{point=()=>{},spawn}={}){
    return exclusive(async ops=>{
      const name=path(id),marker=manifest(id);
      if(stat(name)||stat(marker))throw Object.assign(Error('Cut already exists'),{code:'EEXIST',notExecuted:true});
      const {bytes,sourceDevice,targetDevice}=await ops.native({operation:'file.measure',databasePath:source,input:{destination:name}});
      assert.equal(sourceDevice,device);assert.equal(targetDevice,device);
      assert.ok(bytes<=cap);
      await ops.boundary();
      try{
        const copy=await ops.native({operation:'file.copy',databasePath:source,targetDev:device,input:{destination:name}},spawn);
        assert.equal(copy.verified,true);
        const info={id,format:1,app:pkg.version,at:now(),references:[],...await proof(name,ops)};
        const draft=file(id,'pending');
        const data=JSON.stringify(info);
        assert.ok(Buffer.byteLength(data)<=manifestLimit);
        fs.writeFileSync(draft,data,{mode:0o600,flag:'wx',flush:true});
        sync(directory);
        await point('before');
        await ops.boundary();
        // Linking the manifest is the only commit point. Never replace a
        // previous cut or publish by enumerating sqlite files after restart.
        fs.linkSync(draft,marker);
        sync(directory);
        await point('after');
        fs.unlinkSync(draft);
        sync(directory);
        return info;
      }catch(error){
        throw Object.assign(Error('Reconcile cut before retry',{cause:error}),{
          code:'STORAGE_OUTCOME_UNKNOWN',causeCode:error.code,notExecuted:false
        });
      }
    });
  }

  function restore(id){
    return exclusive(async ops=>{
      const start=performance.now(),name=path(id);
      const info=JSON.parse(read(manifest(id),manifestLimit));
      assert.equal(info.id,id);assert.equal(info.app,pkg.version);assert.equal(info.format,1);
      assert.deepEqual(info.references,[]);
      assert.equal(checksum(name),info.sha256,'SHA-256 mismatch');
      assert.deepEqual(info,{id,format:1,app:pkg.version,at:info.at,references:[],...await proof(name,ops)});
      await ops.boundary();
      // This is a closed, standalone, verified image. The open WAL source
      // is only ever read via SQLite backup in the native child.
      const restored=file(randomUUID().replaceAll('-',''),'restore');
      fs.copyFileSync(name,restored,fs.constants.COPYFILE_EXCL);
      sync(restored);sync(directory);
      assert.equal(checksum(restored),info.sha256);
      const restoredProof=await proof(restored,ops);
      for(const key of Object.keys(restoredProof))assert.deepEqual(restoredProof[key],info[key]);
      return {id,restored,cut:restoredProof.cut,ageMs:now()-info.at,elapsedMs:performance.now()-start};
    });
  }
  return {manager,pressure,volumes,db,jobs,receipt,refresh,advance,source,directory,path,manifest,
    publish,restore,faults,peaks,checksum};
}

test('a WAL generation reopens by manifest with aliases, material history and the committed receipt',async t=>{
  const f=fixture(t),cut=queryCut(f.db);
  assert.equal(cut.publications,12);assert.equal(cut.revisions,13);assert.ok(cut.aliases>=12);
  assert.equal(cut.cursor,1);assert.equal(stat(f.source+'-wal').size>0,true);
  f.db.exec('BEGIN IMMEDIATE');
  f.jobs.advance({...f.receipt,cursor:1,transitionId:'after'});
  const info=await f.publish('one');
  f.db.exec('COMMIT');
  assert.deepEqual(info.cut,cut);
  assert.equal(f.jobs.get({jobId}).cursor,2);
  assert.ok(info.schema>0);
  assert.deepEqual(info.checks,['integrity','foreign-keys']);
  assert.equal(stat(f.manifest('one')).mode&0o777,0o600);
  await assert.rejects(f.publish('one'),{code:'EEXIST',notExecuted:true});
  await f.advance(2);
  const result=await f.restore('one');
  assert.deepEqual(result.cut,cut);
  assert.equal(result.ageMs,2000);
  assert.equal(f.checksum(f.path('one')),info.sha256);
  const checked=await admittedMaintenance('file.check',result.restored,{unit:'integrity'},f.manager);
  assert.equal(checked.results[0].complete,true);
  const isolated=new Database(result.restored,{fileMustExist:true});
  try{
    const replay=new CycleContinuations(isolated).advance(f.receipt,()=>assert.fail('duplicate delivery'));
    assert.equal(replay.replayed,true);
    assert.deepEqual(queryCut(isolated),cut);
  }finally{isolated.close();}
  assert.equal(f.volumes.tickets.size,0);
  t.diagnostic(JSON.stringify({bytes:info.bytes,wal:stat(f.source+'-wal').size,peaks:f.peaks,
    generation:info.id,restored:result.id,ageMs:result.ageMs,restoreMs:result.elapsedMs,
    cursorDifference:f.jobs.get({jobId}).cursor-result.cut.cursor}));
});

test('one shared maintenance owner, no fallback on missing destination, pressure or exhausted peak',async t=>{
  const f=fixture(t);
  f.faults.SSD.dev=1;
  f.faults.HDD.dev=1;
  await assert.rejects(f.publish('absent'),{...refused,reason:'wrong-mount'});
  f.faults.HDD.dev=2;
  for(const role of ['SSD','HDD']){
    f.faults[role].availableBytes=f.volumes.policy[role].floorBytes+f.peaks[role]-1;
    await assert.rejects(f.publish('short'),{...refused,reason:'insufficient-space'});
    delete f.faults[role].availableBytes;
  }
  f.pressure.observe({...healthy,ioFull:60});
  await assert.rejects(f.publish('pressure'),refused);
  await f.advance(30);
  await assert.rejects(f.publish('early'),refused);
  assert.deepEqual(fs.readdirSync(f.directory),[]);
  await f.advance(1);
  await f.publish('first',{point:async stage=>{
    if(stage!=='before')return;
    assert.equal(f.pressure.status().heavyActive,1);
    for(const role of ['SSD','HDD'])assert.equal(f.volumes.status(role).pendingBytes,f.peaks[role]);
    await assert.rejects(admittedMaintenance('file.inspect',f.source,{},f.manager),{...refused,reason:'maintenance-busy'});
    await assert.rejects(f.publish('competing'),{...refused,reason:'maintenance-busy'});
  }});
  await assert.rejects(f.publish('burst'),refused);
  await f.advance(1);
  assert.ok(f.volumes.status('HDD').usedBytes>=stat(f.path('first')).size);
  fs.renameSync(f.directory,f.directory+'-offline');
  try{
    await assert.rejects(f.publish('fallback'),refused);
    assert.equal(stat(f.directory),undefined);
    assert.equal(demoNews(f.db,'demo.news').length,12);
  }finally{fs.renameSync(f.directory+'-offline',f.directory);}
  await f.restore('first');
});

test('pre-commit failures leave no marker, lost acknowledgment after commit is reconciled from disk',async t=>{
  const f=fixture(t),initial=await f.publish('old');
  const uncertain={code:'STORAGE_OUTCOME_UNKNOWN',notExecuted:false};
  for(const stage of ['before','after']){
    await assert.rejects(f.publish(stage,{point:where=>{if(where===stage)throw Error('interrupted');}}),uncertain);
    assert.equal(Boolean(stat(f.manifest(stage))),stage==='after');
    assert.equal(f.pressure.status().heavyActive,0);
    assert.equal(f.volumes.tickets.size,0);
  }
  await assert.rejects(f.restore('before'),{code:'ENOENT'});
  await assert.rejects(f.publish('after'),{code:'EEXIST'});
  assert.deepEqual((await f.restore('after')).cut,initial.cut);
  await assert.rejects(f.publish('disconnect',{point:()=>{f.faults.HDD.identity='changed';}}),
    {...uncertain,causeCode:'STORAGE_RESOURCE_PRESSURE'});
  assert.equal(stat(f.manifest('disconnect')),undefined);
  assert.equal(f.volumes.status('HDD').reason,'mount-changed');
  delete f.faults.HDD.identity;
  await f.refresh();
  await assert.rejects(f.publish('full',{point:()=>{throw Object.assign(Error('out of space'),{code:'ENOSPC'});}}),
    {...uncertain,causeCode:'ENOSPC'});
  await f.advance(29);
  await assert.rejects(f.publish('early'),{...refused,reason:'write-failed'});
  await f.advance(1);
  assert.deepEqual((await f.restore('old')).cut,initial.cut);
  assert.equal(stat(f.manifest('full')),undefined);
});

test('pressure during native backup cancels the real child before the heavy slot is released',async t=>{
  const f=fixture(t);
  let child;
  await assert.rejects(f.publish('interrupted',{spawn:(...args)=>{
    child=fork(...args);
    child.once('spawn',()=>{
      f.pressure.observe({...healthy,ioFull:60});
      assert.equal(f.pressure.status().heavyActive,1);
    });
    return child;
  }}),{code:'STORAGE_OUTCOME_UNKNOWN',causeCode:'STORAGE_RESOURCE_PRESSURE',notExecuted:false});
  assert.equal(child.signalCode,'SIGKILL');
  assert.equal(child.connected,false);
  assert.equal(f.pressure.status().heavyActive,0);
  assert.equal(f.volumes.tickets.size,0);
  assert.equal(stat(f.manifest('interrupted')),undefined);
  await assert.rejects(f.publish('retry'),refused);
  await f.advance(31);
  assert.equal((await f.publish('retry')).cut.cursor,1);
});

test('native crash is reaped, corrupt candidates and changed hashes cannot supersede the last restorable cut',async t=>{
  const f=fixture(t),good=await f.publish('good');
  let child;
  await assert.rejects(f.publish('crash',{spawn:(...args)=>{
    child=fork(...args);
    child.once('spawn',()=>child.kill('SIGKILL'));
    return child;
  }}),{code:'STORAGE_OUTCOME_UNKNOWN',notExecuted:false});
  assert.equal(child.signalCode,'SIGKILL');assert.equal(child.connected,false);
  assert.equal(stat(f.manifest('crash')),undefined);
  assert.equal(f.pressure.status().heavyActive,0);
  await f.publish('bad');
  const corrupt=f.path('bad'),bytes=fs.readFileSync(corrupt);
  bytes.fill(0,0,16);
  fs.writeFileSync(corrupt,bytes);
  await assert.rejects(f.restore('bad'),/SHA-256 mismatch/);
  const marker=f.manifest('bad'),info=JSON.parse(fs.readFileSync(marker));
  fs.writeFileSync(marker,JSON.stringify({...info,sha256:f.checksum(corrupt)}));
  await assert.rejects(f.restore('bad'),{code:'SQLITE_NOTADB'});
  assert.equal(f.checksum(f.path('good')),good.sha256);
  assert.deepEqual((await f.restore('good')).cut,good.cut);
});
