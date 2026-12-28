import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import Database from 'better-sqlite3';
import {createAppServer} from '../editorialServer.js';
import {localRadar} from '../localRadar.js';
import {migrate} from '../storage/migrate.js';
import {SqlNewsArchive} from '../storage/sqlNewsArchive.js';
import {SituationStore} from '../storage/situations.js';
import {RadarSituationConsumer} from '../services/radarSituationConsumer.js';
import {publicationNotice} from '../controllers/newsController.js';

const iso=time=>new Date(time).toISOString();
const article=(id,title='Missile strike in Kyiv')=>({id,title,url:'https://example.org/'+id,provider:'rss',
  dataMode:'observed',language:'en',publishedAt:iso(Date.now()-5000),usagePolicy:'headline-only-link-out'});
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'ogid-consumer-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return join(dir,'fixture.sqlite');
}
async function waitForCut(business) {
  for(let n=0;n<200;n++){
    const state=await business.situations.status();
    if(!state.hasMore || state.errorCode)return state;
    await delay(25);
  }
  assert.fail('The normal radar cycle did not drain its journals');
}

test('normal radar cycle consumes both streams across restart, including records beyond the visible feed',async t=>{
  const databasePath=fixture(t);
  const db=new Database(databasePath);
  db.pragma('journal_mode=WAL');
  migrate(db);
  const archive=new SqlNewsArchive(db);
  try{
    archive.ingest(Array.from({length:510},(_,i)=>article('prior-'+i,'Missile strike in Kyiv report '+i)));
    const source='awareness-centcom-dvids';
    db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?,?,?)').run(source,source,'shadow','{}');
    const insert=db.prepare('INSERT INTO awareness_events VALUES(?,?,?,?,?)');
    db.transaction(()=>{
      for(let n=0;n<505;n++){
        const key='private-'+n;
        insert.run(key,source,iso(Date.now()),1,JSON.stringify({eventId:key,source:{sourceId:source},revision:1,
          title:'Private release',status:'released',kind:'official_security_release'}));
      }
    })();
  }finally{archive.close();db.close();}
  const options=localRadar({OGID_RADAR_RSS:'1'});
  const start=async()=>{
    const app=createAppServer({...options,port:0,disableBackgroundRefresh:true,news:{...options.news,providers:[]},
      storage:{...options.storage,enabled:true,businessEnabled:true,databasePath}});
    await app.start();
    return app;
  };
  let runtime=await start();
  try{
    let b=runtime.app.locals.business;
    await runtime.orchestrator.runCycle();
    const before=await waitForCut(b);
    assert.deepEqual(before.streams.map(s=>s.processedEntries),[505,510]);
    assert.deepEqual(before.streams.map(s=>s.bootstrapUpper),[505,510]);
    assert.equal(before.streams[0].excludedEntries,505);
    assert.equal(before.domainSequence,510);
    const old=await b.situations.changes({limit:100});
    assert.ok(old.items.length && old.items.every(item=>item.historical));
    await runtime.stop();
    runtime=await start();
    b=runtime.app.locals.business;
    const target=article('target','Earthquake in Odesa');
    await b.news.ingest([target,...Array.from({length:105},(_,n)=>article('new-'+n,'Missile strike in Kyiv report '+n)),
      article('unclassified','Local report'),article('hidden','Public report')]);
    await b.news.ingest([{id:'hidden',publicationStatus:'withdrawn'}]);
    await runtime.orchestrator.runCycle();
    const state=await waitForCut(b);
    assert.equal(state.errorCode,null);
    assert.equal(state.streams[1].bootstrapUpper,510);
    assert.equal(state.streams[1].lastSequence,state.streams[1].headSequence);
    const page=await b.news.getLiveFeed({limit:100});
    assert.ok(page.news.length<=100 && !page.news.some(item=>item.url===target.url));
    const list=await b.situations.list({});
    assert.ok(list.items.some(row=>row.title===target.title));
    assert.doesNotMatch(JSON.stringify(list),/Private release|Public report/);
    const changes=await b.situations.changes({sinceSequence:before.outboxSequence});
    assert.equal(changes.items[0].historical,false);
    await runtime.orchestrator.runCycle();
    assert.equal((await waitForCut(b)).outboxSequence,state.outboxSequence);
  }finally{await runtime.stop();}
});

test('a shadow release passed by the cursor is indexed silently only after review, then redacted on revocation',t=>{
  const db=new Database(fixture(t));t.after(()=>db.close());
  migrate(db);
  const store=new SituationStore(db);
  const source='awareness-centcom-dvids';
  const event={eventId:'private',source:{sourceId:source},revision:1,title:'Hidden headline',kind:'official_security_release',
    status:'released',observedAt:iso(Date.now()),publishedAt:iso(Date.now()-5000)};
  const sync=entries=>store.syncRadar({entries});
  sync([]);
  db.prepare('INSERT INTO sources VALUES(?,?,?,?)').run(source,source,'shadow','{}');
  db.prepare('INSERT INTO awareness_events VALUES(?,?,?,?,?)').run(event.eventId,source,event.observedAt,1,JSON.stringify(event));
  store.processPage();
  assert.equal(store.list().items.length,0);
  sync([[source,event.eventId,1]]);
  assert.ok(store.status().hasMore);
  store.processPage();
  const [item]=store.list().items;
  assert.equal(item.title,event.title);
  assert.equal(item.historical,true);
  assert.equal(store.changes().items.length,1);
  sync([[source,event.eventId,1]]);
  assert.equal(store.status().hasMore,false);
  sync([]);
  for(const view of [store.list(),store.detail({id:item.id}),store.revisions({id:item.id}),store.changes()])
    assert.doesNotMatch(JSON.stringify(view),/Hidden headline/);
  assert.equal(db.prepare('SELECT count(*) n FROM geopolitical_alerts').get().n,0);
});

test('denial, prediction and opinion cannot be marked priority',()=>{
  const now=Date.now();
  for(const modality of ['negated','prospective','opinion','mixed']){
    const row={...article('x'),publishedAtQuality:'source',contentRevision:1,archiveFirstSeenAt:iso(now),
      threatLevel:'critical',classification:{modality}};
    assert.notEqual(publicationNotice(row,now-60000,now),'priority');
  }
});

test('a lost ACK is reconciled before the drain advances to a distinct page',async t=>{
  const db=new Database(fixture(t));t.after(()=>db.close());
  migrate(db);
  const store=new SituationStore(db);
  store.syncRadar({entries:[]});
  const archive=new SqlNewsArchive(db);
  t.after(()=>archive.close());
  archive.ingest(Array.from({length:30},(_,n)=>({...article('replica-'+n),originChainId:'same-wire'})));
  const requests=[];
  const consumer=new RadarSituationConsumer({
    manager:{},socketServer:{broadcast(){}},
    business:{situations:{
      status:()=>store.status(),
      processPage(input){
        requests.push(input.requestId);
        const result=store.processPage(input);
        if(requests.length===1)throw new Error('ACK lost');
        return result;
      }
    }}
  });
  t.after(()=>consumer.stop());
  consumer.pending=true;
  await assert.rejects(consumer.drain(),/ACK lost/);
  consumer.wake();
  await consumer.task;
  assert.equal(consumer.errorCode,null);
  assert.equal(requests[0],requests[1]);
  assert.notEqual(requests[1],requests[2]);
  assert.equal(store.status().domainSequence,30);
  assert.equal(store.status().outboxSequence,30);
  assert.equal(store.status().hasMore,false);
  assert.equal(store.changes({limit:50}).items.filter(item=>item.changeKind==='new-report').length,1);
  assert.equal(db.prepare('SELECT count(*) n FROM geopolitical_alerts').get().n,1);
  assert.equal(store.changes({limit:50}).items.filter(item=>item.editorialChange==='first').length,1);
  const latest=store.list().items[0];
  assert.equal(latest.editorialChange,'none');
  assert.ok(latest.notice);
  assert.equal(latest.notice.transition,'first');
  assert.equal(latest.notice.changeId,latest.id+':1');
  assert.equal(db.prepare('SELECT count(*) n FROM situation_requests').get().n,1);
});
