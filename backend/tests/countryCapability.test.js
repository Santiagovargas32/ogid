import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import Database from 'better-sqlite3';
import {createAppServer} from '../server.js';

const token = 'country-capability-fixture-only-token';
const readPath = '/api/intel/country-instability/result';
const requestPath = '/api/intel/country-instability/requests';

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'ogid-country-capability-'));
  const databasePath=join(directory,'db.sqlite');
  let app;
  t.after(async()=>{
    try{await app?.stop();}
    finally{rmSync(directory,{recursive:true,force:true});}
  });
  const connect=async()=>{
    app=createAppServer({host:'127.0.0.1',port:0,disableBackgroundRefresh:true,
      storage:{enabled:true,businessEnabled:true,databasePath},news:{providers:[],rssFeeds:[]},
      awareness:{mode:'off'},agent:{mode:'off'},ai:{provider:'none',mode:'off'},
      market:{enabled:false,historyPersist:false,historyDir:directory,initialTickers:[],tickers:[]},
      security:{allowLocalAdmin:false,adminApiToken:''},
      mcpOperatorCredentials:[{token,scopes:['intel:refresh']}]});
    await app.start();
    return app;
  };
  function count(){
    const db=new Database(databasePath,{readonly:true,fileMustExist:true});
    try{
      return Object.fromEntries([
        ['jobs',"SELECT count(*) FROM analysis_jobs WHERE method_version='country-instability-v1'"],
        ['runs',"SELECT count(*) FROM analysis_runs WHERE kind='country-instability.calculate'"],
        ['inputRows',"SELECT count(*) FROM analysis_inputs WHERE analysis_id IN (SELECT analysis_id FROM analysis_runs WHERE kind='country-instability.calculate')"],
        ['latest',"SELECT count(*) FROM analysis_latest WHERE analysis_id IN (SELECT analysis_id FROM analysis_runs WHERE kind='country-instability.calculate')"],
        ['commands',"SELECT count(*) FROM storage_commands WHERE operation='country-instability.calculate'"]
      ].map(([k,s])=>[k,db.prepare(s).pluck().get()]));
    }finally{db.close();}
  }
  const url=path=>'http://127.0.0.1:'+app.server.address().port+path;
  const http=async(path,status,init)=>{
    const res=await fetch(url(path),init);
    const body=await res.json();
    assert.ok([status].flat().includes(res.status),JSON.stringify(body).slice(0,400));
    return body.data??body.error;
  };
  const get=()=>http(readPath+'?countries=ES',200);
  const submit=(requestId,status=[202,200],body={countries:['ES']},credential=token)=>http(requestPath,status,{
    method:'POST',headers:{'Content-Type':'application/json','X-OGID-MCP-Operation':'intel.country-instability.request',
      authorization:'Bearer '+credential},body:JSON.stringify({requestId,...body})
  });
  const ingest=async revision=>{
    const article={id:'country-capability-article',title:'España investiga protestas durante la crisis económica '+revision,
      url:'https://example.org/country-capability-fixture',publishedAt:new Date(Date.now()-3600000).toISOString(),
      provider:'fixture-rss',revision,countryMentions:['ES'],usagePolicy:'headline-only-link-out'};
    await app.storageManager.request('domain.call',{service:'news',method:'ingest',args:[[article]]});
  };
  return {connect,count,http,get,submit,ingest};
}

test('country capability has a strictly stored read, scoped requests, and durable reuse',async t=>{
  const f=fixture(t),app=await f.connect();
  await f.ingest(1);
  const before=f.count();
  assert.deepEqual(before,{jobs:0,runs:0,inputRows:0,latest:0,commands:0});
  const cold=await f.get();
  assert.equal(cold.lifecycle.status,'not-calculated');
  assert.equal(cold.generatedAt,null);
  assert.equal(cold.lifecycle.stale,true);
  assert.equal((await f.submit('country-denied-001',403,undefined,'wrong-fixture-token')).code,'MCP_OPERATOR_FORBIDDEN');
  assert.equal((await f.submit('country-invalid-01',400,{countries:['ZZ']})).code,'UNSUPPORTED_COUNTRY');
  assert.equal((await f.http(readPath+'?force=1',401)).code,'ADMIN_AUTH_REQUIRED');
  assert.deepEqual(f.count(),before);

  const [left,right]=await Promise.all([f.submit('country-request-01'),f.submit('country-request-01')]);
  assert.equal(left.jobId,right.jobId);
  assert.equal(left.asOf,right.asOf);
  assert.deepEqual(left.requestedRevision,right.requestedRevision);
  assert.ok([left,right].some(a=>a.reused));
  await app.storageManager.advancedCoordinator.tasks.get(left.jobId);
  const warm=await f.get();
  assert.equal(warm.schemaVersion,'country-instability-snapshot-v1');
  assert.equal(warm.capability,'country-instability-v1');
  assert.equal(warm.lifecycle.status,'ready');
  assert.equal(warm.lifecycle.asOf,left.asOf);
  assert.deepEqual(warm.lifecycle.calculatedRevision,warm.lifecycle.requiredRevision);
  assert.deepEqual(warm.lifecycle.calculatedRevision,left.requestedRevision);
  assert.equal(warm.inputManifest,undefined);
  assert.equal(warm.countryInstability.ranking[0].iso2,'ES');
  assert.deepEqual(f.count(),{jobs:1,runs:1,inputRows:1,latest:1,commands:1});
  assert.ok(app.storageManager.queryManager.recentCommands.some(c=>c.operation==='runtime.load'&&c.status==='completed'));

  await f.ingest(2);
  const stale=await f.get();
  assert.equal(stale.generatedAt,warm.generatedAt);
  assert.equal(stale.lifecycle.status,'stale');
  assert.notDeepEqual(stale.lifecycle.calculatedRevision,stale.lifecycle.requiredRevision);
  const reused=await f.submit('country-request-01',200);
  assert.equal(reused.jobId,left.jobId);
  assert.equal(reused.asOf,left.asOf);
  assert.equal((await f.submit('country-request-01',409,{countries:['US']})).code,'STORAGE_IDEMPOTENCY_CONFLICT');

  const next=await f.submit('country-request-02');
  await app.storageManager.advancedCoordinator.tasks.get(next.jobId);
  const current=await f.get();
  assert.notEqual(current.lifecycle.availableRevision,warm.lifecycle.availableRevision);
  assert.deepEqual(current.lifecycle.calculatedRevision,next.requestedRevision);
  assert.deepEqual(f.count(),{jobs:2,runs:2,inputRows:2,latest:1,commands:2});
  await app.stop();

  const reopened=await f.connect();
  const historical=await f.submit('country-request-01',200);
  assert.equal(historical.jobId,left.jobId);
  assert.equal(historical.asOf,left.asOf);
  assert.equal((await f.get()).lifecycle.availableRevision,current.lifecycle.availableRevision);
  assert.equal(reopened.storageManager.advancedCoordinator.tasks.size,0);
  assert.deepEqual(f.count(),{jobs:2,runs:2,inputRows:2,latest:1,commands:2});
});

test('a claimed country calculation recovers its frozen input revisions at startup',async t=>{
  const f=fixture(t), first=await f.connect();
  await f.ingest(1);
  const input={options:{countries:['ES'],windowHours:24},
    context:{snapshot:{countries:{ES:{score:44}}}},requestId:'country-restart-01'};
  // The admission and the lease are both committed. Interrupt between claim and
  // computation so that startup must use the old job instead of current news.
  const receipt=await first.storageManager.localRequest('snapshot.countryPrepare',input);
  const claimed=await first.storageManager.request('snapshot.claim',{jobId:receipt.jobId,owner:'worker-before-restart'});
  assert.equal(claimed.revisions.articleWatermark,receipt.requestedRevision.articleWatermark);
  await f.ingest(2);
  await first.stop();

  const restarted=await f.connect();
  await restarted.storageManager.advancedCoordinator.tasks.get(receipt.jobId);
  const original=await f.submit('country-restart-01',200);
  assert.equal(original.status,'complete');
  assert.equal(original.asOf,receipt.asOf);
  assert.deepEqual(original.requestedRevision,receipt.requestedRevision);
  const latest=await f.get();
  assert.equal(latest.lifecycle.stale,true);
  assert.deepEqual(latest.lifecycle.calculatedRevision,receipt.requestedRevision);
  assert.ok(latest.lifecycle.requiredRevision.articleWatermark>receipt.requestedRevision.articleWatermark);
  assert.equal(latest.countryInstability.ranking[0].currentRiskScore,44);
  assert.equal(latest.newsCoverage.revision,receipt.requestedRevision.news);
  assert.deepEqual(f.count(),{jobs:1,runs:1,inputRows:1,latest:1,commands:1});
});
