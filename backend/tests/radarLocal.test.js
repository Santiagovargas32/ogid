import {projectNewsMeta,NEWS_FRESHNESS_POLICY} from '../services/news/newsFreshness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import Database from 'better-sqlite3';
import {localRadar,radarDatabase} from '../localRadar.js';
import {createAppServer} from '../editorialServer.js';
import {publicationNotice} from '../controllers/newsController.js';
import {fetchAggregatedNews} from '../services/news/newsAggregatorService.js';
import {SignalCorrelatorService} from '../services/intel/signalCorrelator.js';
import {latestRadarCut,RadarMaintenance} from '../storage/radarMaintenance.js';
import {generationCards} from '../../frontend/js/resourceView.js';

test('local radar opts in to seven direct RSS channels and a dedicated database only',()=>{
  assert.deepEqual(localRadar({}),{});
  assert.deepEqual(localRadar({NODE_ENV:'test',OGID_RADAR_RSS:'1'}),{});
  assert.throws(()=>localRadar({OGID_RADAR_RSS:'1',STORAGE_DB_PATH:'old.sqlite'}));
  const {storage,news,backupRadar}=localRadar({OGID_RADAR_RSS:'1'});
  assert.equal(backupRadar,false);
  assert.equal(storage.databasePath,radarDatabase);
  assert.deepEqual(news.providers,['rss']);
  assert.equal(news.rssFeeds.length,7);
  assert.ok(news.rssFeeds.every(f=>!f.generated && !f.disabled && f.url.startsWith('https://')));
  assert.equal(news.rssAggregateIntervalMs,0);
});

test('RSS outage returns no fake headlines and a cold baseline emits no anomaly',async()=>{
  const result=await fetchAggregatedNews({providers:['rss'],query:'news',allowSyntheticFallback:false,
    rssWorkerFetch:async()=>{throw Error('offline');}});
  assert.equal(result.sourceMode,'unavailable');
  assert.deepEqual(result.articles,[]);
  const signals=new SignalCorrelatorService();
  signals.recordSnapshot({}, {items:Array.from({length:10},()=>({topicTags:['conflict']}))});
  assert.ok(signals.getAnomalies().items.every(item=>!item.isAnomalous));
});

test('priority flag only on a fresh first publication observed since launch',()=>{
  const now=Date.now(),boot=now-60000;
  const row={provider:'rss',dataMode:'observed',publishedAt:new Date(now-30000).toISOString(),
    archiveFirstSeenAt:new Date(now-1000).toISOString(),contentRevision:1,publishedAtQuality:'source',threatLevel:'elevated'};
  assert.equal(publicationNotice(row,boot,now),'priority');
  assert.equal(publicationNotice({...row,threatLevel:'monitoring'},boot,now),'new');
  for(const override of [{publicationStatus:'withdrawn'},{synthetic:true},{dataMode:'historical'},
    {publishedAtQuality:'invalid'},{contentRevision:2},{publishedAt:new Date(now-61000).toISOString()},
    {archiveFirstSeenAt:new Date(boot-1000).toISOString()},{publishedAt:new Date(now+10000).toISOString()}])
    assert.equal(publicationNotice({...row,...override},boot,now),null);
  assert.equal(publicationNotice(row,now,now),null);
  assert.equal(publicationNotice(row,boot,now+1800000),null);
});

test('isolated full RSS pipeline persists, restores eligibility and reopens without replay',async t=>{
  let hits=0;
  const stamp=new Date(Date.now()-10000).toUTCString();
  const upstream=createServer((req,res)=>{
    hits++;
    res.end('<rss version="2.0"><channel><title>Office</title><item><title>Ukraine and Russia peace talks</title>'+
      '<guid>test-42</guid><link>https://example.org/talks</link><description>unlicensed</description>'+
      '<pubDate>'+new Date(Date.now()-3600000).toUTCString()+'</pubDate></item>'+
      '<item><title>Ukraine air raid and missile strike after ceasefire collapses</title>'+
      '<guid>test-43</guid><link>https://example.org/ceasefire</link><pubDate>'+stamp+'</pubDate></item></channel></rss>');
  });
  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  const dir=mkdtempSync(join(tmpdir(),'ogid-radar-'));
  t.after(async()=>{await new Promise(r=>upstream.close(r));rmSync(dir,{recursive:true,force:true});});
  const filename=join(dir,'private.sqlite');
  for(let i=0;i<2;i++){
    const options=localRadar({OGID_RADAR_RSS:'1'});
    const runtime=createAppServer({...options,port:0,disableBackgroundRefresh:true,
      storage:{...options.storage,databasePath:filename,enabled:true,businessEnabled:true},
      news:{...options.news,rssFeeds:[{label:'Office',url:'http://127.0.0.1:'+upstream.address().port+'/feed'}]}});
    try{
      await runtime.start();
      const page=async()=> (await (await fetch('http://127.0.0.1:'+runtime.server.address().port+'/api/intel/news')).json()).data;
      if(!i)runtime.config.radarStartedAt=Date.parse(stamp)-5000;
      assert.equal((await page()).news.length,2*i);
      await runtime.orchestrator.runCycle();
      const {news}=await page();
      assert.equal(news.length,2);
      assert.equal(news[0].notice,i?null:'priority');
      assert.equal(news[1].notice,null);
      assert.equal(runtime.config.news.directRssOnly,true);
      assert.equal(news[0].provider,'rss');
      assert.ok(!JSON.stringify(news).includes('unlicensed'));
      assert.equal(hits,1);
      assert.equal((await runtime.storageManager.request('storage.reclaimRadar',{})).skipped,true);
    }finally{await runtime.stop();}
  }
  const db=new Database(filename,{readonly:true});
  try {
    assert.equal(db.pragma('auto_vacuum',{simple:true}),2);
    assert.equal(db.prepare('SELECT count(*) FROM article_revisions').pluck().get(),2);
    assert.equal(db.prepare("SELECT count(*) FROM pipeline_runs WHERE pipeline_id='rss'").pluck().get(),1);
    assert.equal(db.prepare("SELECT count(*) FROM runtime_snapshots WHERE kind GLOB 'rss-canonical-feed:*'").pluck().get(),1);
  }finally{db.close();}
});

test('no backup fallback when the external device is missing or a generation is incomplete',async()=>{
  const id='radar-1797374084682';
  assert.throws(()=>latestRadarCut([id+'.json']),{reason:'incomplete-generation'});
  assert.throws(()=>latestRadarCut([id+'.sqlite']),{reason:'incomplete-generation'});
  assert.equal(latestRadarCut([id+'.sqlite',id+'.json','legacy.json']),id);
  const manager={pressure:{assert(){}},volumes:{refresh:async()=>{},status:()=>({valid:false,reason:'wrong-mount'})}};
  const service=new RadarMaintenance(manager);
  await service.tick(3);
  assert.equal(manager.generationStatus().deferred.reason,'wrong-mount');
  assert.match(generationCards({generation:service.status()})[0].title,/HDD local/);
  await service.stop();
});

test('stored cut and health expire together without another provider response',()=>{
  const now=Date.now();
  const corpus={eligibleCount:2,latestGeopoliticalPublishedAt:new Date(now-300000).toISOString(),
    lastSuccessfulCheckAt:new Date(now).toISOString(),freshnessPolicy:NEWS_FRESHNESS_POLICY};
  const meta={sourceMode:'live',corpus};
  const next=projectNewsMeta(meta,now+600001);
  assert.equal(next.sourceMode,'stale');
  assert.equal(next.corpus.freshness.acquisitionStatus,'stale');
  assert.equal(next.dataQuality.news.reason,'acquisition-check-expired');
  assert.equal(next.sourceMeta.corpus,next.corpus);
  assert.equal(meta.sourceMode,'live');
  assert.equal(projectNewsMeta({sourceMeta:{corpus}},now).sourceMode,'live');
});
