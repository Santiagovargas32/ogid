import {StorageManager} from '../storage/StorageManager.js';
import {NotModifiedCoordinator} from '../storage/awarenessPollContinuation.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAppServer} from '../editorialServer.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RadarAwareness,officialChannels,reviewChannel} from '../services/awareness/radarAwareness.js';
import {localRadar} from '../localRadar.js';
import {createAwarenessEvent} from '../services/awareness/awarenessParsers.js';

const DAY=86400000;
const iso=t=>new Date(t).toISOString();
const release=(source,now)=>createAwarenessEvent({source,title:'Ukraine maritime security report',
  canonicalUrl:source.url.includes('dvidshub')?'https://www.dvidshub.net/news/123/report':'https://www.war.gov/News/Releases/Release/123/',
  publishedAt:iso(now-100000),observedAt:iso(now-5000)});

test('each official publisher needs a full week, 95% successful checks and attributable dated records',()=>{
  const now=Date.now();
  for(const source of officialChannels){
    const status={status:'healthy',observationStartedAt:iso(now-7*DAY)};
    const events=[release(source,now)];
    const polls=Array.from({length:600},(_,i)=>({completedAt:iso(now-i*7*DAY/600),outcome:i<30?'error':'ok'}));
    const review=(patch={},rows=polls,items=events)=>reviewChannel(source,{...status,...patch},rows,items,now);
    assert.equal(review().admitted,true);
    assert.equal(review({observationStartedAt:iso(now-7*DAY+1)}).admitted,false);
    assert.equal(review({},polls.slice(1,5)).admitted,false);
    assert.equal(review({runtimeBlocked:true}).admitted,false);
    assert.equal(review({},[]).admitted,false);
    for(const bad of [{publishedAt:null},{publishedAt:iso(now+1)},{canonicalUrl:'https://example.org/news/1'},
      {title:''},{source:{...events[0].source,official:false}}]){
      assert.equal(review({},polls,[{...events[0],...bad}]).admitted,false);
    }
    polls[31].outcome='error';
    assert.equal(review().admitted,false);
  }
});

test('reviewed public projection deduplicates cross-posts and drops country centroids',()=>{
  const now=Date.now(),radar=new RadarAwareness({}, {},()=>{});
  for(const source of officialChannels){
    const e=release(source,now);
    radar.store.events.set(e.eventId,e);
    radar.store.sourceStatuses.set(source.sourceId,{sourceId:source.sourceId,observationStartedAt:iso(now-7*DAY),status:'healthy'});
    radar.store.pollHistories.set(source.sourceId,Array.from({length:1008},(_,i)=>({completedAt:iso(now-(1007-i)*600000),outcome:'ok'})));
  }
  radar.project(now);
  const snapshot=radar.snapshot({});
  assert.equal(snapshot.mode,'visible');
  assert.equal(snapshot.sourceStatus.length,2);
  assert.equal(snapshot.recent.length,1);
  assert.equal(snapshot.recent[0].location,null);
  assert.equal(radar.snapshot({domain:['macro']}).recent.length,0);
});

test('real writer stores both security channels, public API and websocket keep shadow items private',async t=>{
  const options=localRadar({OGID_RADAR_RSS:'1',OGID_RADAR_AWARENESS:'1'});
  const calls=[];
  const dir=mkdtempSync(join(tmpdir(),'ogid-awareness-'));
  const runtime=createAppServer({port:0,disableBackgroundRefresh:true,news:{...options.news,providers:[]},
    storage:{enabled:true,businessEnabled:true,localRadar:true,databasePath:join(dir,'fixture.sqlite')},
    awareness:{...options.awareness,fetchImpl:async url=>{
      const source=officialChannels.find(s=>s.url===url);calls.push(url);
      const event=release(source,Date.now());
      return new Response('<rss version="2.0"><channel><title>Office</title><item><title>'+event.title+'</title><link>'+
        event.canonicalUrl+'</link><pubDate>'+new Date(event.publishedAt).toUTCString()+'</pubDate></item></channel></rss>',
        {headers:{'Content-Type':'application/rss+xml'}});
    }}});
  t.after(async()=>{await runtime.stop();rmSync(dir,{recursive:true,force:true});});
  await runtime.start();
  const get=path=>fetch('http://127.0.0.1:'+runtime.server.address().port+path);
  await runtime.orchestrator.runCycle();
  assert.equal(calls.length,2);
  const saved=await runtime.storageManager.request('runtime.load',{kind:'awareness'});
  assert.equal(saved.events.length,2);
  await runtime.orchestrator.situations.task;
  const {situations}=runtime.app.locals.business;
  const cut=await situations.status();
  assert.equal(cut.streams[0].lastSequence,2);
  assert.equal(cut.streams[0].excludedEntries,2);
  assert.deepEqual((await situations.list({})).items,[]);
  assert.deepEqual((await situations.changes({})).items,[]);
  assert.equal(saved.polls.length,2);
  assert.ok(saved.sourceStatus.every(row=>row.observationStartedAt));
  for (const path of ['/api/intel/awareness-snapshot','/api/intel/snapshot']){
    const {data}=await (await get(path)).json();
    assert.doesNotMatch(JSON.stringify(data),/maritime security report/);
    if(data.review){
      assert.equal(data.mode,'shadow');
      assert.deepEqual(data.recent,[]);
      assert.equal(data.review.length,2);
      assert.ok(data.review.every(row=>row.successes===1&&!row.admitted));
    }
  }
  await runtime.orchestrator.runCycle();
  assert.equal(calls.length,2);
});

test('overlapping reads after different poll commits cannot share the earlier SQLite cut',async()=>{
  let revision=1;
  const reader={request:async()=>{
    const ids=officialChannels.slice(0,revision).map(source=>source.sourceId);
    return {revision,sourceStatus:ids.map(sourceId=>({sourceId})),
      events:ids.map(sourceId=>({eventId:sourceId,source:{sourceId},revision:1})),
      polls:ids.map(sourceId=>({sourceId,poll:{outcome:'ok'}}))};
  }};
  const manager={request:(...args)=>StorageManager.prototype.coalescedRead.call(reader,...args)};
  const store={events:new Map(),pollHistories:new Map(),sourceStatuses:new Map(),revision:0,prune(){}};
  const coordinator=new NotModifiedCoordinator(manager,store);
  const load=i=>coordinator.hydrate({jobId:'commit-'+i,input:{sourceId:officialChannels[i].sourceId}},'ok');
  const first=load(0);
  revision=2;
  const second=load(1);
  await Promise.all([first,second]);
  assert.equal(store.revision,2);
  assert.equal(store.events.size,2);
  assert.deepEqual([...store.pollHistories.values()].map(rows=>rows.length),[1,1]);
});
