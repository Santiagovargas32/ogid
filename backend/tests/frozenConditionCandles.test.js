import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import {migrate} from '../storage/migrate.js';
import {SqlCandleStore} from '../storage/sqlRepositories.js';
import {FrozenConditionCandles} from '../storage/frozenConditionCandles.js';
import {MarketConditionsService} from '../services/market/marketConditionsService.js';
import {captureMarketConditionsContext,calculateFrozenMarketConditions,CONDITIONS_CAPABILITY} from '../storage/marketConditionsCapability.js';
import {SqlNewsArchive} from '../storage/sqlNewsArchive.js';
import {SqlNewsCorpus} from '../storage/sqlNewsCorpus.js';
import {getInstrumentById,listVerifiedInstruments} from '../services/market/instrumentRegistry.js';
import {StorageManager} from '../storage/StorageManager.js';
import {createAppServer} from '../server.js';
import {stableHash} from '../utils/stableHash.js';

const selected=['us-equity-general-dynamics','us-equity-boeing'];
const cut='2026-11-19T22:00:00.000Z', late='2026-11-19T22:10:00.000Z';
function candle(instrumentId,index,day='19',close=100+index/10,observedAt=cut) {
  const open=Date.parse('2026-11-'+day+'T14:30:00.000Z')+index*300000;
  return {instrumentId,interval:'5min',date:'2026-11-'+day,
    openTime:new Date(open).toISOString(),closeTime:new Date(open+300000).toISOString(),
    open:close-1,high:close+1,low:close-2,close,volume:1000+index,
    source:'yahoo',adjusted:true,provenance:{adjustmentMode:'splits'},fetchedAt:observedAt};
}
function engine(candleStore){
  const selectedInstruments=()=>selected.map(getInstrumentById);
  return new MarketConditionsService({now:()=>new Date(cut),candleStore,
    marketWatchlistService:{selectedInstruments},
    stateManager:{getSnapshot:()=>({market:{revision:1},meta:{newsArchiveRevision:2}}),getMarketSignalCorpus:()=>[]},
    awarenessService:{getSnapshot:()=>({mode:'off',revision:0})},intradayCandlesEnabled:true});
}
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'ogid-conditions-frozen-')), file=join(dir,'db.sqlite');
  const db=new Database(file);
  db.pragma('journal_mode=WAL');db.pragma('synchronous=FULL');db.pragma('foreign_keys=ON');
  migrate(db);
  const store=new SqlCandleStore(db,{rootDir:dir});
  const reader=new Database(file,{readonly:true,fileMustExist:true});
  reader.pragma("query_only=ON");
  const watermark=()=>db.prepare('SELECT coalesce(max(rowid),0) FROM candle_revisions').pluck().get();
  t.after(()=>{reader.close();db.close();rmSync(dir,{recursive:true,force:true});});
  return {store,reader,watermark,db};
}

test('market conditions can reopen historical 5min inputs for a two-instrument live and session close calculation', t=>{
  const f=fixture(t);
  const input=selected.flatMap(id=>Array.from({length:78},(_,i)=>candle(id,i)));
  assert.equal(f.store.upsert(input,{now:new Date(cut)}).inserted,input.length);
  const watermark=f.watermark();
  const modes=['live','last-close'];
  const call=(market,anchor)=>market.getSnapshot({anchor,windowMin:60,countries:[]});
  const expected=modes.map(anchor=>call(engine(f.store),anchor));
  assert.ok(expected.every(snapshot=>snapshot.symbols.length===2));
  assert.ok(expected[1].symbols.every(row=>Boolean(row.sessionAsOf)));
  const newVersion=f.store.upsert([candle(selected[0],77,'19',112,late)],{now:new Date(late)});
  assert.equal(newVersion.updated,1);
  assert.notDeepEqual(call(engine(f.store),'live'),expected[0]);
  const reopened=new FrozenConditionCandles(f.reader,{watermark});
  assert.deepEqual(modes.map(anchor=>call(engine(reopened),anchor)),expected);
});

test('work inside a bounded historic window fails before substituting late bars for older covered rows', t=>{
  const f=fixture(t), instrumentId=selected[0];
  const first=candle(instrumentId,1,'17');
  assert.equal(f.store.upsert([first],{now:new Date(cut)}).inserted,1);
  const before=f.watermark();
  const lateRows=['18','19'].flatMap(day=>Array.from({length:78},(_,i)=>candle(instrumentId,i,day,101,late)));
  assert.equal(f.store.upsert(lateRows,{now:new Date(late)}).inserted,lateRows.length);
  const requested={instrumentId,interval:'5min',limit:1,to:cut};
  assert.throws(()=>new FrozenConditionCandles(f.reader,{watermark:before,maxLatePages:0}).query(requested),
    {code:'FROZEN_CANDLE_WINDOW_INCOMPLETE'});
  const historical=new FrozenConditionCandles(f.reader,{watermark:before}).query(requested);
  assert.equal(historical.length,1);
  assert.equal(historical[0].openTime,first.openTime);
  assert.equal(historical[0].close,first.close);
});

test('the draft calculation opens existing candle and news histories under one captured context',async t=>{
  const f=fixture(t);
  const bars=selected.flatMap(id=>Array.from({length:78},(_,i)=>candle(id,i)));
  f.store.upsert(bars,{now:new Date(cut)});
  const writer=new SqlNewsArchive(f.db,{now:()=>Date.parse(cut)});
  const archive=new SqlNewsArchive(f.reader,{analysisOnly:true,now:()=>Date.parse(cut)});
  const newsCorpus=new SqlNewsCorpus(archive,{});
  t.after(()=>{newsCorpus.close();archive.close();writer.close();});
  const article={id:'market-capability-fixture',title:'General Dynamics revises earnings outlook',
    url:'https://example.org/outlook-fixture',publishedAt:'2026-11-19T21:40:00.000Z',
    provider:'fixture-rss',countryMentions:['US'],usagePolicy:'headline-only-link-out'};
  writer.ingest([article]);
  const options={anchor:'live',windowMin:60,countries:['US']};
  const marketInput={selectedInstrumentIds:selected,snapshot:{market:{revision:1}},awareness:{mode:'visible',revision:2}};
  const revisions={news:writer.revision,articleWatermark:f.db.prepare('SELECT max(rowid) FROM article_revisions').pluck().get(),
    candleWatermark:f.watermark()};
  assert.ok(revisions.articleWatermark>0);
  const job={asOf:cut,options,revisions,context:captureMarketConditionsContext(marketInput),capability:CONDITIONS_CAPABILITY};
  const initial=await calculateFrozenMarketConditions({db:f.reader,newsCorpus,analysisOnly:true},job);
  assert.equal(initial.symbols.length,2);
  assert.ok(initial.newsCoverage.analysisCount>0);
  assert.deepEqual(initial.inputRevisions,revisions);
  marketInput.snapshot.market.revision=5;
  writer.ingest([{...article,title:'General Dynamics corrects earnings outlook'}]);
  f.store.upsert([candle(selected[0],77,'19',112,late)],{now:new Date(late)});
  const after=await calculateFrozenMarketConditions({db:f.reader,newsCorpus,analysisOnly:true},job);
  assert.deepEqual(after,initial);
  const updated={...job,context:captureMarketConditionsContext(marketInput),revisions:{...revisions,
    news:writer.revision,candleWatermark:f.watermark(),articleWatermark:f.db.prepare('SELECT max(rowid) FROM article_revisions').pluck().get()}};
  const newer=await calculateFrozenMarketConditions({db:f.reader,newsCorpus,analysisOnly:true},updated);
  assert.notEqual(newer.inputHash,initial.inputHash);
});

test('a claimed conditions job retains its frozen inputs across writer restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ogid-conditions-job-'));
  const databasePath=join(dir,'db.sqlite');
  let manager;
  t.after(async()=>{try{await manager.close();}finally{rmSync(dir,{recursive:true,force:true});}});
  const open=async()=>{
    manager=new StorageManager({enabled:true,businessEnabled:true,databasePath});
    await manager.start();
    await manager.request('domain.configure',{rootDir:dir,instruments:listVerifiedInstruments(),news:{providers:[]},rss:{rssFeeds:[]}});
  };
  await open();
  const captured=captureMarketConditionsContext({selectedInstrumentIds:selected,snapshot:{market:{revision:5}}});
  const options={windowMin:60,anchor:'live',countries:[],instrumentId:selected[0]};
  const read=()=>manager.request('runtime.load',{kind:'conditions-stored',
    options:{options,contextHash:stableHash(captured)}});
  assert.equal((await read()).lifecycle.status,'not-calculated');
  const input={options,context:captured,requestId:'fixture-market-0001'};
  const prepared=await manager.localRequest('snapshot.marketConditionsPrepare',input);
  const claimed=await manager.localRequest('snapshot.claim',{jobId:prepared.jobId,owner:'worker-before-restart'});
  assert.deepEqual(claimed.revisions,prepared.requestedRevision);
  await manager.close();

  await open();
  await manager.advancedCoordinator.tasks.get(prepared.jobId);
  const value=await read();
  assert.equal(value.lifecycle.status,'ready');
  assert.deepEqual(value.symbols.map(row=>row.instrumentId),[options.instrumentId]);
  assert.deepEqual(value.lifecycle.calculatedRevision,prepared.requestedRevision);
  assert.equal(value.inputManifest,undefined);
  const replay=await manager.request('snapshot.marketConditionsPrepare',{...input,context:{instruments:[]}});
  assert.equal(replay.jobId,prepared.jobId);
  assert.equal(replay.status,'complete');
  assert.equal(replay.reused,true);
});

test('global and instrument outlooks have distinct explicit HTTP jobs and read-only results',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ogid-conditions-http-'));
  const token='fixture-market-conditions-authorized-token';
  const databasePath=join(dir,'db.sqlite');
  const app=createAppServer({host:'127.0.0.1',port:0,disableBackgroundRefresh:true,
    storage:{enabled:true,businessEnabled:true,databasePath},news:{providers:[],rssFeeds:[]},
    market:{provider:'',historyPersist:false,historyDir:dir,initialTickers:['GD','BA'],tickers:['GD','BA']},
    awareness:{mode:'off'},agent:{mode:'off'},ai:{provider:'none',mode:'off'},
    security:{allowLocalAdmin:false,adminApiToken:''},mcpOperatorCredentials:[{token,scopes:['intel:refresh']}]});
  t.after(async()=>{try{await app.stop();}finally{rmSync(dir,{recursive:true,force:true});}});
  await app.start();
  const url='http://127.0.0.1:'+app.server.address().port+'/api/market/conditions';
  const actionId='market.conditions.request';
  const post=({credential=token,...input}={})=>fetch(url+'/requests',{method:'POST',
    headers:{'Content-Type':'application/json','X-OGID-MCP-Operation':actionId,authorization:'Bearer '+credential},
    body:JSON.stringify({requestId:'fixture-execute-conditions',anchor:'last-close',windowMin:60,countries:['US'],...input})});
  const read=async(params='')=>{
    const response=await fetch(url+'/result?anchor=last-close&windowMin=60&countries=US'+params);
    assert.equal(response.status,200);
    return (await response.json()).data;
  };
  const counts=()=>{
    const db=new Database(databasePath,{readonly:true,fileMustExist:true});
    try{return db.prepare(`SELECT
      (SELECT count(*) FROM analysis_jobs WHERE method_version=?) AS jobs,
      (SELECT count(*) FROM analysis_runs WHERE kind='conditions.explicitSnapshot') AS runs,
      (SELECT count(*) FROM storage_commands WHERE operation='conditions.explicitSnapshot') AS commands`).get(CONDITIONS_CAPABILITY);}
    finally{db.close();}
  };
  assert.equal((await read()).lifecycle.status,'not-calculated');
  const denied=await post({credential:'wrong-token'});await denied.arrayBuffer();
  assert.equal(denied.status,403);
  assert.deepEqual(counts(),{jobs:0,runs:0,commands:0});
  const accepted=await post();
  const {data:receipt}=await accepted.json();
  assert.equal(accepted.status,202);
  await app.storageManager.advancedCoordinator.tasks.get(receipt.jobId);
  const entire=await read();
  assert.equal(entire.lifecycle.status,'ready',JSON.stringify(entire.lifecycle));
  assert.equal(entire.anchor,'last-close');
  assert.deepEqual(entire.symbols.map(row=>row.instrumentId).sort(),[...selected].sort());
  const instrumentId=selected[0], query='&instrumentId='+encodeURIComponent(instrumentId);
  assert.equal((await read(query)).lifecycle.status,'not-calculated');
  assert.deepEqual(counts(),{jobs:1,runs:1,commands:1});
  const conflict=await post({instrumentId});await conflict.arrayBuffer();
  assert.equal(conflict.status,409);
  const invalid=await post({instrumentId:'not-in-the-catalog',requestId:'fixture-unknown-instrument'});
  assert.equal(invalid.status,404);
  await invalid.arrayBuffer();
  const scoped=await post({instrumentId,requestId:'fixture-instrument-conditions'});
  const {data:instrumentReceipt}=await scoped.json();
  assert.equal(scoped.status,202);
  assert.notEqual(instrumentReceipt.jobId,receipt.jobId);
  await app.storageManager.advancedCoordinator.tasks.get(instrumentReceipt.jobId);
  const one=await read(query);
  assert.equal(one.lifecycle.status,'ready');
  assert.equal(one.filters.instrumentId,instrumentId);
  assert.notEqual(one.lifecycle.availableRevision,entire.lifecycle.availableRevision);
  assert.deepEqual(one.symbols.map(row=>row.instrumentId),[instrumentId]);
  const withoutClock=({calculatedAt,...row})=>row;
  assert.deepEqual(withoutClock(one.symbols[0]),withoutClock(entire.symbols.find(row=>row.instrumentId===instrumentId)));
  assert.equal((await read()).lifecycle.availableRevision,entire.lifecycle.availableRevision);
  const replay=await post();const {data:repeated}=await replay.json();
  assert.equal(replay.status,200);
  assert.equal(repeated.jobId,receipt.jobId);
  assert.deepEqual(counts(),{jobs:2,runs:2,commands:2});
});
