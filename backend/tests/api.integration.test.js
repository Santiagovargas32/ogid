import test from 'node:test';
import assert from 'node:assert/strict';
import {editorialFixture,publication} from './fixtures/editorial.js';

test('REST exposes health and the same SQLite cut through snapshot, feed, search and aggregate',async t=>{
  const {runtime,get}=await editorialFixture(t);
  await runtime.app.locals.business.news.ingest([publication()]);
  const json=async path=>{
    const response=await get('/api/'+path);
    assert.equal(response.status,200,path);
    const result=await response.json();assert.equal(result.ok,true);return result.data;
  };
  const health=await json('health');
  assert.equal(health.server.pid,process.pid);
  assert.equal(health.storage.synchronous,2);
  assert.equal(health.websocket.path,'/ws');
  assert.equal(health.storage.state,'ready');
  assert.equal((await json('health/ready')).status,'ready');
  const snapshot=await json('intel/snapshot?countries=ALL');
  assert.equal(snapshot.news.length,1);assert.equal(snapshot.news[0].title,publication().title);
  assert.ok(snapshot.meta.dataQuality);
  const feed=await json('intel/news?countries=ALL&limit=25');
  assert.deepEqual(feed.news.map(n=>n.id),snapshot.news.map(n=>n.id));
  assert.equal((await json('news/search?q=sanctions')).total,1);
  assert.equal((await json('news/aggregate?limit=10')).items.length,1);
  assert.equal((await json('intel/awareness-snapshot')).mode,'off');
  for(const query of ['query=colombia&fresh=true','countries=ZZZ','limit=0','limit=5&limit=80']){
    assert.equal((await get('/api/intel/news?'+query)).status,400);
  }
  const post=()=>get('/api/intel/refresh',{method:'POST'});
  assert.equal((await post()).status,202);
  const repeated=await post();
  const {data}=await repeated.json();
  assert.ok(['in-progress','cooldown'].includes(data.status));
  assert.equal(repeated.status,data.status==='in-progress'?409:429);
});

test('pipeline status is a cached read, preserving diagnostics and stage failures',async t=>{
  const {runtime,get}=await editorialFixture(t);
  const monitor=runtime.app.locals.pipelineMonitor;
  for(const status of ['completed','degraded','blocked']){
    monitor.update('news',{status,errorCode:status==='completed'?null:'RSS_DEFERRED'});
    await monitor.flush();
    const before=runtime.storageManager.getStatus().completed;
    const {data}=await (await get('/api/admin/pipeline-status')).json();
    assert.equal(data.stages.news.status,status);
    assert.equal(data.storage.state,'ready');
    assert.equal(runtime.storageManager.getStatus().completed,before);
  }
  assert.equal((await get('/api/health/ready')).status,503);
  assert.equal((await get('/api/health/live')).status,200);
});

test('loopback admin access, anonymous restrictions and CSP',async t=>{
  const {get}=await editorialFixture(t);
  const response=await get('/admin');assert.equal(response.status,200);
  assert.match(response.headers.get('content-security-policy'),/script-src 'self'/);
  assert.equal((await get('/api/admin/api-limits')).status,200);
  assert.equal((await get('/admin',{headers:{Origin:'https://example.org'}})).status,403);
  const locked=await editorialFixture(t,{security:{allowLocalAdmin:false,adminApiToken:'fixture-token'}});
  for(const path of ['/admin','/api/admin/pipeline-status','/api/admin/api-limits']){
    assert.equal((await locked.get(path)).status,401);
    assert.equal((await locked.get(path,{headers:{Authorization:'Bearer fixture-token'}})).status,200);
  }
  const health=await (await locked.get('/api/health')).json();
  assert.equal(health.data.server.pid,undefined);assert.equal(health.data.storage.databasePath,undefined);
});

test('retired providers cannot run on manual refresh or create financial endpoints',async t=>{
  const {get,runtime}=await editorialFixture(t,{market:{enabled:true,provider:'yahoo'}});
  assert.equal(runtime.orchestrator.runMarketCycle,undefined);
  await runtime.orchestrator.runManualRefresh();
  for(const path of ['market/quotes','market/impact','market/analytics','market/conditions','market/history','intel/predictions','agent/capabilities','demo/news']){
    assert.equal((await get('/api/'+path)).status,404,path);
  }
});

test('legacy trading schedule cannot enable an automatic job',async t=>{
  const {runtime}=await editorialFixture(t,{disableBackgroundRefresh:false,market:{enabled:true,offHoursStrategy:'skip'}});
  assert.equal(runtime.config.market,undefined);
  assert.equal(runtime.orchestrator.timer,undefined);
  assert.equal(runtime.app.locals.intradayCandleService,undefined);
});
