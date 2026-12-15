import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {statSync} from 'node:fs';
import {createAppServer} from '../../editorialServer.js';

const databasePath=process.env.PROBE_DB;
const app=createAppServer({
  port:0,storage:{enabled:true,businessEnabled:true,databasePath},
  news:{providers:['newsapi'],newsApiKey:'fixture',newsApiBaseUrl:'http://127.0.0.1:'+process.env.PROBE_NEWS_PORT+'/v2',
    intervalMs:600000,query:'Ukraine',language:'en',pageSize:10,rssFeeds:[]}
});

try {
  await app.start();
  globalThis.probeHttpPort=app.server.address().port;
  const get=path=>fetch('http://127.0.0.1:'+globalThis.probeHttpPort+path);
  for(const path of ['/api/agent/v1/brief','/api/agent/v1/sessions','/api/ai/enrichments','/api/chat','/api/models']){
    const response=await get(path);
    assert.equal(response.status,404);
    await response.body.cancel();
  }
  for(const path of ['/','/admin']){
    const html=await (await get(path)).text();
    assert.match(html,/Dashboard/);assert.match(html,/Admin/);
    assert.doesNotMatch(html,/chat-panel|ai-enrichments|agent-|assistant-panel|opencode|llama/i);
  }
  const manager=app.storageManager;
  assert.equal(app.config.agent,undefined);
  await assert.rejects(manager.request('agent.call',{method:'claim'}),{code:'STORAGE_UNKNOWN_OPERATION'});
  for(const kind of ['ai','agent-sessions','model-catalog','ai-budget']){
    for(const operation of ['runtime.load','runtime.save']){
      await assert.rejects(manager.request(operation,{kind,payload:{}}),{code:'STORAGE_INVALID_COMMAND'});
    }
  }
  const {news,situations}=app.app.locals.business;
  await news.ingest([{id:'historical-draft',provider:'agent',title:'PRIVATE_DRAFT',url:'https://example.org/draft',
    publishedAt:new Date().toISOString(),usagePolicy:'headline-only-link-out'}]);
  assert.equal((await news.search({q:'PRIVATE_DRAFT'})).total,0);
  if(process.env.AGENT_MODE){
    const previous=await news.search({q:'Kyiv'});
    assert.equal(previous.total,1);
    assert.equal((await situations.list({kind:'incident'})).items.length,1);
  }
  await app.orchestrator.runManualRefresh();
  const result=await news.search({q:'Kyiv'});
  assert.equal(result.total,1);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_DRAFT/);
  const page=await situations.processPage({budgetMs:100,limit:100});
  assert.equal(page.hasMore,false);
  const groups=await situations.list({});
  const detail=await situations.detail({id:groups.items[0].id});
  const claim=detail.items[0];
  const review={requestId:'review-1',action:'create-incident',entityId:detail.entity.id,title:'Manual editorial review',
    reviewer:'Fixture operator',reason:'Explicitly reviewed report',references:['https://example.org/review'],
    sourceRefs:[{stream:'news',sourceId:claim.sourceId,sourceRevision:claim.sourceRevision}]};
  const receipt=await situations.review(review);
  assert.deepEqual(await situations.review(review),receipt);
  const incident=await situations.detail({id:receipt.id});
  assert.equal(incident.entity.currentness.current,true);
  assert.doesNotMatch(JSON.stringify({groups,detail,incident}),/PRIVATE_DRAFT/);
  const health=await (await get('/api/health')).json();
  assert.equal(health.data.storage.synchronous,2);
  assert.equal(health.data.storage.state,'ready');
  const wal=()=>statSync(databasePath+'-wal').size;
  await delay(150);
  const start=wal(),rss=process.memoryUsage().rss,at=performance.now(),usage=process.resourceUsage();
  await delay(1000);
  const after=process.resourceUsage();
  const sample={legacy:Boolean(process.env.AGENT_MODE),idleMs:Math.round(performance.now()-at),rss,
    rssEnd:process.memoryUsage().rss,walGrowth:wal()-start,blockOutputs:after.fsWrite-usage.fsWrite};
  console.log('IDLE '+JSON.stringify(sample));
  assert.equal(sample.walGrowth,0);
} finally {await app.stop();}
