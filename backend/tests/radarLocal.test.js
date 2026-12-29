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

test('local radar opts in to reviewed direct RSS channels and a dedicated database only',()=>{
  assert.deepEqual(localRadar({}),{});
  assert.deepEqual(localRadar({NODE_ENV:'test',OGID_RADAR_RSS:'1'}),{});
  assert.throws(()=>localRadar({OGID_RADAR_RSS:'1',STORAGE_DB_PATH:'old.sqlite'}));
  const {storage,news,backupRadar}=localRadar({OGID_RADAR_RSS:'1'});
  assert.equal(backupRadar,false);
  assert.equal(storage.databasePath,radarDatabase);
  assert.deepEqual(news.providers,['rss']);
  assert.equal(news.rssFeeds.length,45);
  assert.equal(new Set(news.rssFeeds.map(f=>f.url)).size,45);
  const ids=new Set(news.rssFeeds.map(f=>f.sourceId));
  for(const id of ['rss-us-defense-releases','rss-coindesk','rss-cftc-press-releases','rss-federal-reserve-press-releases','rss-sec-press-releases'])assert.ok(!ids.has(id));
  for(const id of ['rss-eu-council-press-releases','rss-uk-ministry-of-defence','rss-cisa-advisories','rss-bellingcat'])assert.ok(ids.has(id));
  assert.ok(news.rssFeeds.every(f=>!f.url.includes('news.google.com')&&!f.queryProvider&&f.role!=='discovery'));
  assert.equal(news.rssFeedsPerCycle,5);
  assert.equal(news.rssGlobalConcurrency,2);
  assert.equal(news.rollingFeedHours,24);
  assert.equal(localRadar({OGID_RADAR_RSS:'1'}).awareness.mode,'off');
  assert.equal(localRadar({OGID_RADAR_RSS:'1',OGID_RADAR_AWARENESS:'1'}).awareness.mode,'shadow');
  assert.ok(news.rssFeeds.every(f=>!f.generated && !f.disabled && f.url.startsWith('https://')));
  assert.equal(news.rssAggregateIntervalMs,0);
});

test('direct publisher links and update-only feeds preserve the source date semantics',async()=>{
  const {parseFeedArticles}=await import('../services/news/providers/rssProvider.js');
  const entry=(id,link)=>parseFeedArticles('<rss><channel><item><title>Press</title><link>'+link+
    '</link><a10:updated>2026-01-02T03:04:05Z</a10:updated></item></channel></rss>','Press',{sourceId:id})[0];
  const path='/pressroom/releases/press595.php';
  assert.equal(entry('rss-eia-press-releases',path).url,'https://www.eia.gov'+path);
  assert.equal(entry('rss-cisa-news',path).url,path);
  const update=entry('rss-eu-council-press-releases','https://www.consilium.europa.eu/en/press/');
  assert.equal(update.publishedAt,null);
  assert.equal(update.updatedAt,'2026-01-02T03:04:05.000Z');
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
  let hits=0,accept;
  const stamp=new Date(Date.now()-10000).toUTCString();
  const upstream=createServer((req,res)=>{
    hits++;
    accept=req.headers.accept;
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
      const timing=runtime.app.locals.radarLatency.snapshot();
      assert.equal(timing.initial.n,i?0:2);
      assert.equal(timing.initial.publication.n,i?0:2);
      assert.equal(news[0].notice,i?null:'priority');
      assert.equal(news[1].notice,null);
      assert.equal(runtime.config.news.directRssOnly,true);
      assert.equal(news[0].provider,'rss');
      assert.ok(!JSON.stringify(news).includes('unlicensed'));
      assert.equal(hits,1);
      assert.match(accept,/text\/xml/);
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

test('priority survives the publisher cap and the inbox does not replay old or invalid news',async()=>{
  const {radarSelection}=await import('../storage/sqlNewsCorpus.js');
  const {rssAlerts}=await import('../../frontend/js/awareness.js');
  const now=Date.now();
  const urgent={id:'urgent',provider:'rss',dataMode:'observed',publishedAtQuality:'source',contentRevision:1,
    publishedAt:new Date(now-300000).toISOString(),threatLevel:'critical',notice:'priority'};
  const regular=Array.from({length:100},(_,id)=>({...urgent,id,threatLevel:'low',notice:null}));
  const cut=radarSelection([...regular,urgent],regular,100);
  assert.equal(cut.length,100);
  assert.equal(cut[0],urgent);
  assert.equal(rssAlerts(cut,now).length,1);
  assert.equal(rssAlerts(cut,now)[0].notify,true);
  assert.equal(rssAlerts([{...urgent,notice:null}],now)[0].notify,false);
  for(const patch of [{synthetic:true},{publicationStatus:'withdrawn'},{publishedAtQuality:'fallback'},
    {publishedAt:new Date(now-86400001).toISOString()},{publishedAt:new Date(now+1).toISOString()}])
    assert.deepEqual(rssAlerts([{...urgent,...patch}],now),[]);
});

test('radar maps international mentions without an invented point or an antimeridian stripe',async()=>{
  const {radarMentions}=await import('../services/news/newsClassification.js');
  const {countryNumbers,unwrapCountries}=await import('../utils/radarCountries.js');
  assert.deepEqual(radarMentions('France and Cuba meet in México',['ES']),['ES','FR','CU','MX']);
  assert.deepEqual(radarMentions('Papua New Guinea asks us about Jordan'),['PG']);
  assert.deepEqual(radarMentions('US and UK meet in Cuba'),['US','GB','CU']);
  assert.deepEqual(radarMentions('New agreement with Cuba and Cuba'),['CU']);
  const {feature}=await import('topojson-client');
  const {default:world}=await import('world-atlas/countries-110m.json',{with:{type:'json'}});
  for(const {id,geometry} of unwrapCountries(feature(world,world.objects.countries)).features){
    if (!id || Number(id)===countryNumbers.AQ) continue;
    assert.ok(Object.values(countryNumbers).includes(Number(id)),id);
    const polygons=geometry.type==='Polygon'?[geometry.coordinates]:geometry.coordinates;
    for(const polygon of polygons) for(const ring of polygon) for(let i=1;i<ring.length;i++)
      assert.ok(Math.abs(ring[i-1][0]-ring[i][0])<=180,id);
  }
});
