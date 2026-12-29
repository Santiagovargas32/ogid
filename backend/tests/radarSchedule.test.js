import test from 'node:test';
import assert from 'node:assert/strict';
import {RssCanonicalPipeline} from '../services/news/rssCanonicalPipeline.js';
import {buildCanonicalRssCatalog} from '../services/news/rssCanonicalCatalog.js';
import RefreshOrchestratorService from '../services/refreshOrchestratorService.js';

test('polling never shortens a publisher minimum, even with zero random jitter',async()=>{
  let now=1_000_000;
  const catalog=buildCanonicalRssCatalog({primaryFeeds:[{url:'https://example.org/a',minPollIntervalMs:900000}]});
  const p=new RssCanonicalPipeline({catalog,now:()=>now,random:()=>0,fetchImpl:async()=>new Response('<rss><channel/></rss>')});
  await p.runCycle();
  now+=899999;
  assert.equal(p.selectEligible().length,0);
  now++;
  assert.equal(p.selectEligible().length,1);
  await p.stop();
});

test('official slots share the batch, survive an RSS failure and empty ticks skip projection',async()=>{
  const calls=[];
  let fail=false;
  const task=new RefreshOrchestratorService({
    config:{radarStartedAt:1,news:{lightRadar:true,providers:['rss'],rssFeedsPerCycle:5}},
    monitor:{run:(_name,fn)=>fn()},
    manager:{request:async (_op,input)=>{calls.push(input.maxFeedsPerCycle);if(fail)throw Error('offline');return {skipped:true};}}
  });
  task.awareness={dueCount:()=>2,collect:async()=>{calls.push('official')}};
  task.project=async()=>{calls.push('project')};
  await task.runCycle();
  fail=true;
  await assert.rejects(task.runCycle(),/offline/);
  assert.deepEqual(calls,[3,'official',3,'official']);
  assert.ok(task.nextDelay()<=60000);
});

test('overdue feeds waiting their turn do not age a newly completed projection',async()=>{
  const monitor=new PipelineMonitor(),now=Date.now();
  const task=new RefreshOrchestratorService({
    config:{radarStartedAt:1,news:{lightRadar:true,providers:['rss'],rssFeedsPerCycle:5}},
    monitor,manager:{request:async()=>({nextPollAt:now-120000})}
  });
  task.project=async()=>monitor.update('news.projection',{status:'completed',lastSuccessAt:new Date().toISOString()});
  await task.runCycle();
  const stage=monitor.snapshot()['news.projection'];
  assert.equal(stage.status,'completed');
  assert.ok(Date.parse(stage.freshness.nextRunAt)>=now+5000);
  assert.equal(task.nextDelay(),5000);
});

import {resolveEditorialIdentity} from '../services/news/publisherIdentity.js';
import {localRadar} from '../localRadar.js';

test('direct publisher requires both a registered channel and its exact article destination',()=>{
  const base={provider:'rss',sourceId:'rss-guardian-world',url:'https://www.theguardian.com/story'};
  const valid=resolveEditorialIdentity(base);
  assert.equal(valid.publisherId,'the-guardian');
  assert.equal(valid.publisherResolution.reason,'direct-feed-and-item-host');
  assert.equal(valid.originChainId,null);
  assert.equal(valid.sourcePriority.assessed,false);
  assert.deepEqual(resolveEditorialIdentity({...base,...valid}),valid);
  for(const extra of [{url:'https://www.theguardian.com.invalid/story'},{url:'https://unknown.theguardian.com/story'},
    {sourceId:'rss-fake'},{publisher:'Reuters'},{publisherCandidate:{url:'https://unrelated.invalid/'}},
    {provenance:{sourceId:'other'}},{source:{type:'generated_search'}}])
    assert.equal(resolveEditorialIdentity({...base,...extra}).publisherId,null);
  const feeds=localRadar({OGID_RADAR_RSS:'1'}).news.rssFeeds;
  const itemHosts={'rss-new-york-times-world':'www.nytimes.com','rss-washington-post-world':'www.washingtonpost.com',
    'rss-sky-news-world':'news.sky.com','rss-nbc-world':'www.nbcnews.com','rss-npr-world':'www.npr.org'};
  assert.equal(feeds.length,45);
  for(const feed of feeds){
    const host=itemHosts[feed.sourceId] || new URL(feed.url).hostname;
    const result=resolveEditorialIdentity({provider:'rss',url:'https://'+host+'/item',sourceId:feed.sourceId});
    assert.ok(result.publisherId,feed.sourceId);
    assert.equal(result.originChainId,null);
  }
});

test('drain a cold rotation without early retries or exceeding the shared batch',async()=>{
  let now=Date.now(),state='normal',left=45;
  const task=new RefreshOrchestratorService({
    config:{news:{lightRadar:true,providers:['rss'],rssFeedsPerCycle:5}},
    manager:{pressure:{status:()=>({state})},request:async(_,opts)=>{
      left-=opts.maxFeedsPerCycle;
      return {skipped:true,nextPollAt:now};
    }}
  });
  const start=now;
  while(left>0){await task.runCycle();now+=2000;if(left>0)now+=task.nextDelay(now);}
  assert.equal(now-start,58000);
  state='critical';
  assert.equal(task.nextDelay(now),60000);
  state='normal';
  task.nextPollAt=now+12000;
  assert.equal(task.nextDelay(now),12000);
  task.nextPollAt=null;
  assert.equal(task.nextDelay(now),60000);
  task.monitor={run:(_name,fn)=>fn()};
  task.awareness={dueCount:()=>15,collect:n=>assert.equal(n,2)};
  await task.runCycle();
  assert.equal(left,-3);
});

import {prioritizeArticles} from '../services/news/rssCanonicalPipeline.js';
import {articleIdentity} from '../services/news/articleIdentity.js';
test('backfill yields to recent items and corrections without inverting versions',()=>{
  const now=Date.now();
  const row=(id,age)=>({url:'https://example.test/'+id,publishedAt:new Date(now-age).toISOString()});
  const old=row('old',90000000),a=row('a',90000000),b=row('b',90000000),c=row('c',1),a2=row('a',2);
  assert.deepEqual(prioritizeArticles([old,a,b,c,a2],new Set([articleIdentity(b)]),now),[a,b,c,a2,old]);
});

import {PipelineMonitor} from '../services/pipelineMonitor.js';
test('only a projected, successful poll clears the collection error',async()=>{
 const monitor=new PipelineMonitor();
 monitor.update('news',{status:'degraded',errorCode:'STORAGE_RESOURCE_PRESSURE'});
 let response={skipped:true},projected;
 const task=new RefreshOrchestratorService({monitor,config:{news:{providers:['rss'],lightRadar:true}},manager:{request:async()=>response}});
 task.project=async()=>projected;
 await task.runCycle();
 assert.equal(monitor.snapshot().news.status,'degraded');
 response={sourceMeta:{rssAcquisition:{acquisition:{attempted:1,successfulChecks:1}}}};
 await task.runCycle();
 assert.equal(monitor.snapshot().news.status,'degraded');
 projected={meta:{revision:1}};
 await task.runCycle();
 assert.equal(monitor.snapshot().news.errorCode,null);
});

import {ResourceAdmission} from '../storage/resourceAdmission.js';
test('host IO at the page threshold defers before dispatch without consuming a poll or recording recovery',async()=>{
  let t=100000;
  const pressure=new ResourceAdmission({now:()=>t});
  const sample=ioFull=>pressure.observe({ioFull,memoryFull:0,availableBytes:4*1024**3});
  sample(0);
  const calls=[];
  const task=new RefreshOrchestratorService({
    config:{news:{lightRadar:true,providers:['rss'],rssFeedsPerCycle:5}},
    manager:{pressure,request:async()=>{calls.push('rss');return {skipped:true};}}
  });
  task.awareness={dueCount:()=>1,collect:async()=>{calls.push('official')}};
  task.monitor={run:(_name,fn)=>fn()};
  t+=1000;sample(8);
  assert.equal(pressure.status().state,'normal');
  await task.runCycle();
  assert.deepEqual(calls,[]);
  assert.equal(task.nextDelay(),5000);
  assert.equal(pressure.status().radarGate.reason,'io-pressure');
  for(let i=0;i<5;i++){t+=1000;sample(i===4?0:8);}
  await task.runCycle();
  assert.deepEqual(calls,['rss','official']);
  assert.deepEqual(pressure.status().radarGate,{deferrals:1,reason:null,waitingSince:null,lastReason:'io-pressure',waitMs:5000});
});
