import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import {StorageManager} from '../storage/StorageManager.js';
import {createAppServer} from '../server.js';
import {listVerifiedInstruments} from '../services/market/instrumentRegistry.js';
import {pressureError} from '../storage/resourceAdmission.js';
import {stableHash} from '../utils/stableHash.js';

const options = {instrumentIds:['us-equity-general-dynamics']};
const refresh = (manager, args=options) => manager.request('domain.call',{service:'scenarios',method:'refresh',args:[args]});
const unknown = () => Object.assign(Error('Fixture lost SQLite receipt'),{code:'STORAGE_OUTCOME_UNKNOWN'});
const pressure = () => pressureError({state:'degraded',reason:'scenario-fixture'});
const scope = 'research:scenarios';

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(),'ogid-scenario-durable-')), databasePath=join(directory,'db.sqlite');
  let manager;
  async function start() {
    manager = new StorageManager({enabled:true,businessEnabled:true,databasePath});
    await manager.start();
    await manager.request('domain.configure',{rootDir:directory,instruments:listVerifiedInstruments(),news:{providers:[]},rss:{rssFeeds:[]}});
    return manager;
  }
  function sql(work, readonly=true) {
    const db = new Database(databasePath,{readonly,fileMustExist:true});
    try { return work(db); } finally { db.close(); }
  }
  function counts() {
    return sql(db=>Object.fromEntries([
      ['staged',"SELECT count(*) FROM runtime_snapshots WHERE kind='scenario-evaluation-input'"],
      ['effects',"SELECT count(*) FROM alert_rows WHERE collection='scenarios'"],
      ['changes',"SELECT count(*) FROM signal_changes"],
      ['receipts',"SELECT count(*) FROM acquisition_jobs WHERE status='complete' AND json_extract(job_json,'$.scope')='research:scenarios'"],
      ['audit',"SELECT count(*) FROM pipeline_runs WHERE run_id GLOB 'scenario-eval-*'"]
    ].map(([k,q])=>[k,db.prepare(q).pluck().get()])));
  }
  t.after(async()=>{
    try{await manager?.close();}
    finally{rmSync(directory,{recursive:true,force:true});}
  });
  await start();
  return {start,sql,counts,directory,databasePath,get manager(){return manager;}};
}

test('scenario evaluation survives writer restart and lost ACK, under the original cut and policy', async t => {
  const f = await fixture(t);
  const previous = f.manager;
  const request = previous.request.bind(previous);
  let acquired;
  previous.request = (op,input,...rest) => {
    if (op==='continuation.scenarioApply') {
      acquired = input;
      return Promise.reject(pressure());
    }
    return request(op,input,...rest);
  };
  await assert.rejects(refresh(previous),{code:'STORAGE_RESOURCE_PRESSURE'});
  const accepted = await previous.scenarioContinuation.pending();
  assert.equal(accepted.scope,scope);
  assert.equal((await previous.scenarioContinuation.shutdownReport())[0].durable,true);
  assert.deepEqual(f.counts(),{staged:1,effects:0,changes:0,receipts:0,audit:0});
  await previous.close();

  const restarted = await f.start();
  const actual = restarted.request.bind(restarted);
  restarted.request = async (op,input,...rest) => {
    const result = await actual(op,input,...rest);
    if (op==='continuation.scenarioApply') throw unknown();
    return result;
  };
  const analysis = restarted.analysisManager.request.bind(restarted.analysisManager);
  restarted.analysisManager.request = (op,...rest) => {
    assert.notEqual(op,'scenarios.prepare','recovery must use the frozen input');
    return analysis(op,...rest);
  };
  const completed = await restarted.scenarioContinuation.recover();
  assert.equal(completed.jobId,accepted.jobId);
  assert.ok(completed.fence > acquired.fence);
  assert.equal(completed.input.result.asOf,accepted.input.at);
  assert.equal(completed.input.result.changes,3);
  assert.deepEqual(await actual('continuation.scenarioApply',{jobId:completed.jobId,owner:completed.owner,
    fence:completed.fence,cursor:0}),{...completed,replayed:true});
  await assert.rejects(actual('continuation.scenarioApply',acquired),{code:'CONTINUATION_LEASE_LOST'});
  assert.deepEqual(f.counts(),{staged:0,effects:3,changes:3,receipts:1,audit:1});
  assert.equal(await restarted.scenarioContinuation.recover(),null);
});

test('scenario effect and all receipts roll back together, and worker state is reloaded', async t => {
  const f = await fixture(t);
  f.sql(db=>db.exec(`CREATE TRIGGER fail_scenario_receipt BEFORE UPDATE ON acquisition_jobs
    WHEN new.status='complete' AND json_extract(new.job_json,'$.scope')='research:scenarios'
    BEGIN SELECT RAISE(ABORT,'scenario receipt fixture'); END`),false);
  await assert.rejects(refresh(f.manager));
  assert.deepEqual(f.counts(),{staged:1,effects:0,changes:0,receipts:0,audit:0});
  f.sql(db=>db.exec('DROP TRIGGER fail_scenario_receipt'),false);
  const completed = await f.manager.scenarioContinuation.recover();
  assert.equal(completed.input.result.changes,3);
  assert.deepEqual(f.counts(),{staged:0,effects:3,changes:3,receipts:1,audit:1});
});

for (const committed of [false,true]) test('scenario admission '+(committed?'lost ACK':'pressure')+' retains exact work and excludes a competing request', async t => {
  const f = await fixture(t), manager=f.manager;
  const request=manager.request.bind(manager);
  let entered,release;
  const reachingStage=new Promise(resolve=>{entered=resolve;});
  const block=new Promise(resolve=>{release=resolve;});
  let intent;
  manager.request = async (op,input,...rest)=>{
    if (op==='continuation.scenarioStage' && !intent) {
      intent=structuredClone(input);
      entered();
      await block;
      if (!committed) throw pressure();
      await request(op,input,...rest);
      throw unknown();
    }
    return request(op,input,...rest);
  };
  const first=refresh(manager);
  try {
    await Promise.race([reachingStage,first]);
    const repeated=refresh(manager);
    await assert.rejects(refresh(manager,{instrumentIds:['us-equity-nvidia']}),{code:'STORAGE_CONTINUATION_BUSY'});
    release();
    const expected={code:committed?'STORAGE_OUTCOME_UNKNOWN':'STORAGE_RESOURCE_PRESSURE'};
    await Promise.all([assert.rejects(first,expected),assert.rejects(repeated,expected)]);
    const [report] = await manager.scenarioContinuation.shutdownReport();
    assert.equal(report.jobId,intent.jobId);
    assert.equal(report.durable,committed);
    if (!committed) assert.equal(report.verification,'unconfirmed');
    assert.equal(f.counts().effects,0);

    manager.request = (op,input,...rest) => {
      if(op==='continuation.scope' && input.scope===scope) return Promise.reject(unknown());
      return request(op,input,...rest);
    };
    assert.equal((await manager.scenarioContinuation.shutdownReport())[0].verification,'unknown');
    manager.request=request;
    const retried=await refresh(manager);
    assert.equal(retried.asOf,intent.prepared.at);
    assert.deepEqual(f.counts(),{staged:0,effects:3,changes:3,receipts:1,audit:1});
  } finally {
    release();
    await first.catch(()=>{});
  }
});

test('scenario deletion follows an accepted pending evaluation and cannot be undone by its replay', async t => {
  const f=await fixture(t), manager=f.manager;
  const input=await manager.analysisManager.request('scenarios.prepare',options);
  const staged=await manager.request('continuation.scenarioStage',{jobId:'scenario-eval-delete-order',prepared:input});
  const monday=new Date(input.at);
  monday.setUTCDate(monday.getUTCDate()-(monday.getUTCDay()+6)%7);
  const scenarioId='scenario-'+stableHash([options.instrumentIds[0],'central',monday.toISOString().slice(0,10)]).slice(0,36);
  const deletion=await manager.request('domain.call',{service:'scenarios',method:'remove',args:[{scenarioId,reason:'fixture'}]});
  assert.equal(deletion.deleted,scenarioId);
  const job=await manager.request('continuation.get',{jobId:staged.jobId});
  assert.equal(job.status,'complete');
  await manager.request('continuation.scenarioApply',{jobId:job.jobId,owner:job.owner,fence:job.fence,cursor:0});
  assert.deepEqual(f.counts(),{staged:0,effects:2,changes:4,receipts:1,audit:1});
});

test('startup recovers a pending scenario before the authenticated HTTP refresh can admit new work', async t=>{
  const f = await fixture(t), prior=f.manager;
  const prepared=await prior.analysisManager.request('scenarios.prepare',options);
  const jobId='scenario-eval-startup';
  await prior.request('continuation.scenarioStage',{jobId,prepared});
  await prior.close();

  const token='scenario-fixture-only-test-operator-key';
  const app=createAppServer({host:'127.0.0.1',port:0,disableBackgroundRefresh:true,
    storage:{enabled:true,businessEnabled:true,databasePath:f.databasePath},
    news:{providers:[],rssFeeds:[]},awareness:{mode:'off'},agent:{mode:'off'},ai:{provider:'none',mode:'off'},
    security:{allowLocalAdmin:false,adminApiToken:''},
    market:{enabled:false,historyPersist:false,historyDir:f.directory,initialTickers:[],tickers:[]},
    mcpOperatorCredentials:[{token,scopes:['signals:generate']}]});
  try{
    await app.start();
    const initial=await app.storageManager.request('continuation.get',{jobId});
    assert.equal(initial.status,'complete');
    assert.equal(initial.input.result.asOf,prepared.at);
    assert.deepEqual(f.counts(),{staged:0,effects:3,changes:3,receipts:1,audit:1});
    const url='http://127.0.0.1:'+app.server.address().port+'/api/research/scenarios/refresh';
    const body=JSON.stringify(options);
    const unauthorized=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body});
    await unauthorized.arrayBuffer();
    assert.equal(unauthorized.status,401);
    assert.equal(f.counts().receipts,1);
    const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token,'x-ogid-mcp-operation':'research.scenarios.refresh'},body});
    const value=await response.json();
    assert.equal(response.status,200,JSON.stringify(value));
    assert.equal(value.data.changes,0);
    assert.deepEqual(f.counts(),{staged:0,effects:3,changes:3,receipts:2,audit:2});
  }finally{await app.stop();}
});
