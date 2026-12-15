import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {migrate} from '../storage/migrate.js';
import {createAppServer} from '../editorialServer.js';
import {SqlNewsArchive} from '../storage/sqlNewsArchive.js';
import {restoreEditorialQuotas} from '../storage/editorialScope.js';
import {OGID_OPERATIONS} from '../contracts/ogidOperations.js';
import {publication} from './fixtures/editorial.js';

const protectedTables=['market_datasets','instruments','article_instruments','instrument_aliases','quote_observations',
  'candles','candle_revisions','candle_validations','indicator_values','market_projection_state',
  'financial_continuation_inputs','acquisition_jobs','alert_rows'];
const preserved=db=>Object.fromEntries(protectedTables.map(name=>[name,db.prepare('SELECT * FROM '+name).all()]));

function seed(file,article){
  const db=new Database(file);
  db.pragma('journal_mode=WAL');
  db.pragma('synchronous=FULL');
  migrate(db);
  const archive=new SqlNewsArchive(db);
  try{
    archive.ingest([article]);
    const current=archive.getItem(article.id).article;
    const {id}=current;
    archive.save({...current,instrumentIds:['old'],analysisFeatures:{...current.analysisFeatures,financial:1}});
    db.exec(`
      UPDATE article_revisions SET payload_json=json_set(payload_json,'$.sectors',json('["old"]'),'$.analysisFeatures.financial',1);
      INSERT INTO instruments VALUES('old','OLD','legacy',NULL,NULL,'{}');
      INSERT INTO quote_observations VALUES('q','old',NULL,'2026-01-01','former','past',1,'{}');
      INSERT INTO market_datasets VALUES('d','former','raw','{}');
      INSERT INTO candles VALUES('old','1day','raw','d','s','2026-01-01','2026-01-02',1,1,1,1,2,1,'2026-01-02','{}',NULL);
      INSERT INTO article_instruments SELECT article_id,'old','{}' FROM articles;
      INSERT INTO pipeline_runs VALUES('old','market-quotes','2026-01-01',NULL,'running','{}',NULL);
      INSERT INTO pipeline_stage_state VALUES('market.acquire','running','2026-01-01','{}');
      INSERT INTO pipeline_stage_state VALUES('news.acquire','running','2026-01-01','{}');
      INSERT INTO acquisition_jobs VALUES('old','old','cycle-continuation-v1','pending','a','a',
        '{"phase":"financial-ingestion","scope":"news","owner":"prior","leaseUntil":1}');
      INSERT INTO acquisition_jobs VALUES('other','other','market-persistence','pending','a','a','{}');
      INSERT INTO financial_continuation_inputs VALUES('old',0,'{}');
      INSERT INTO runtime_snapshots VALUES('provider-quota','a','{"providers":{"yahoo":{"marker":1},"twelve":{"marker":1}}}');
    `);
    for(const name of protectedTables)for(const op of ['INSERT','UPDATE','DELETE']){
      db.exec('CREATE TRIGGER forbid_'+name+'_'+op+' BEFORE '+op+' ON '+name+" BEGIN SELECT RAISE(ABORT,'unexpected legacy write'); END");
    }
    return {id,before:preserved(db),revision:db.prepare('SELECT * FROM article_revisions').get()};
  }finally{archive.close();db.close();}
}

test('editorial recovery preserves legacy jobs and prices, ignoring old configuration even with the scheduler enabled',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ogid-retired-')),databasePath=join(dir,'fixture.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const article={...publication(),title:'Oil shipping and trade sanctions in Russia',url:'https://example.org/oil?utm_source=wire'};
  const {before,id,revision}=seed(databasePath,article);
  const requests=[];
  const provider=createServer((req,res)=>{requests.push(req.url);res.writeHead(503).end();});
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  t.after(()=>provider.close());
  const base='http://127.0.0.1:'+provider.address().port;
  const old=process.env;
  process.env={...old,MARKET_PROVIDER:'yahoo',MARKET_PROVIDER_FALLBACK:'twelve',MARKET_TWELVE_API_KEY:'fake',
    MARKET_INTRADAY_CANDLES_ENABLED:'1',MARKET_DAILY_CANDLES_ENABLED:'1',MARKET_TICKERS:'OLD',
    MARKET_YAHOO_BASE_URL:base,MARKET_TWELVE_BASE_URL:base,MARKET_REFRESH_INTERVAL_MS:'1'};
  t.after(()=>{process.env=old;});
  for(let pass=0;pass<2;pass++){
    const app=createAppServer({port:0,storage:{enabled:true,businessEnabled:true,databasePath},
      market:{enabled:true},news:{providers:['yahoo','twelve'],rssFeeds:[]}});
    try{
      await app.start();
      const {news}=app.app.locals.business;
      const manager=app.storageManager;
      assert.deepEqual(app.config.news.providers,[]);
      assert.equal(app.orchestrator.timer,undefined);
      assert.deepEqual(await manager.request('continuation.pending',{}),[]);
      await assert.rejects(manager.request('continuation.claim',{jobId:'old',owner:'new'}),{code:'CONTINUATION_UNKNOWN'});
      await assert.rejects(manager.request('domain.call',{service:'candles',method:'get'}),{code:'STORAGE_UNKNOWN_OPERATION'});
      const get=path=>fetch('http://127.0.0.1:'+app.server.address().port+'/api/'+path);
      for(const field of ['symbols','instrumentIds','sectors','tickers'])assert.equal((await get('news/search?'+field+'=old')).status,400);
      for(const path of ['admin/api-limits','intel/snapshot','health','news/search?q=sanctions']){
        const response=await get(path);
        assert.equal(response.status,200);
        assert.doesNotMatch(await response.text(),/yahoo|twelve|market-quotes|instrumentIds|"financial"|price"|sectors"/i);
      }
      const result=(await news.getItem(article.id)).article;
      assert.equal(result.id,id);
      assert.equal(result.url,'https://example.org/oil');
      assert.equal(result.instrumentIds,undefined);
      assert.equal(result.analysisFeatures.financial,undefined);
      assert.equal(result.contentRevision,pass+1);
      if(!pass){
        await news.ingest([article]);
        assert.equal((await news.getItem(id)).article.revision,1);
        await news.ingest([{...article,id:'second-route',sourceId:'aggregator',url:'https://example.org/oil?gclid=2'}]);
        assert.equal((await news.getItem('second-route')).article.contentRevision,1);
        await news.ingest([{...article,title:article.title+' corrected'}]);
      }
      const updated=(await news.getItem('second-route')).article;
      assert.equal(updated.id,id);
      assert.equal(updated.contentRevision,2);
      assert.equal(updated.provenances.length,2);
      await app.orchestrator.runManualRefresh();
    }finally{await app.stop();}
    const db=new Database(databasePath,{readonly:true});
    try{
      assert.deepEqual(preserved(db),before);
      assert.deepEqual(db.prepare('SELECT * FROM article_revisions WHERE revision=1').get(),revision);
      assert.equal(db.prepare("SELECT status FROM pipeline_runs WHERE run_id='old'").get().status,'running');
      assert.equal(db.prepare("SELECT status FROM pipeline_stage_state WHERE stage_id='market.acquire'").get().status,'running');
      assert.equal(db.prepare("SELECT status FROM pipeline_stage_state WHERE stage_id='news.acquire'").get().status,'failed');
      assert.deepEqual(db.pragma('foreign_key_check'),[]);
    }finally{db.close();}
  }
  assert.deepEqual(requests,[]);
});

test('news reads and writes never consult an instrument registry, including text containing symbols',()=>{
  const statements=[],dir=mkdtempSync(join(tmpdir(),'ogid-editorial-sql-'));
  const db=new Database(join(dir,'fixture.sqlite'),{verbose:sql=>statements.push(sql)});
  db.pragma('journal_mode=WAL');db.pragma('synchronous=FULL');migrate(db);
  const archive=new SqlNewsArchive(db);
  archive.reader.prepare=new Proxy(archive.reader.prepare,{apply(target,self,args){statements.push(args[0]);return Reflect.apply(target,self,args);}});
  try{
    statements.length=0;
    archive.ingest([{...publication(),title:'Apple AAPL energy sanctions',instrumentIds:['old'],sectors:['old']}]);
    assert.equal(archive.search({q:'sanctions'}).total,1);
    assert.equal(archive.getItem('fixture-1').article.instrumentIds,undefined);
    assert.doesNotMatch(statements.join('\n'),/\b(instruments|instrument_aliases|article_instruments|candles|quote_observations)\b/i);
  }finally{archive.close();db.close();rmSync(dir,{recursive:true,force:true});}
  const tracker={providers:{},ensureProvider(id){this.providers[id]={};}};
  restoreEditorialQuotas(tracker,{providers:{rss:{count:1},yahoo:{},twelve:{}}});
  assert.deepEqual(tracker.providers,{rss:{count:1}});
  assert.doesNotMatch(JSON.stringify(OGID_OPERATIONS),/market|instrumentIds|quotes|sectors|portfolio|candles/i);
  for(const path of ['../package.json','../package-lock.json','../../frontend/index.html','../../frontend/admin.html','../../frontend/js/dashboard.js','../../frontend/js/admin.js']){
    assert.doesNotMatch(readFileSync(new URL(path,import.meta.url),'utf8'),/yahoo-finance|twelvedata|market-quotes|\/api\/market|market-data|prediction-engine/i);
  }
});
