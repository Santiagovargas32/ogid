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
