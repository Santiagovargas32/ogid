import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import Database from 'better-sqlite3';
import WebSocket from 'ws';
import {createAppServer} from '../server.js';
import {pressureError} from '../storage/resourceAdmission.js';

const temporaryPressure=()=>pressureError({state:'degraded',reason:'fixture-before-secondary'});
const signalScope={scope:'signals:news'};

async function fixture(t,{awarenessMode='off'}={}) {
  const directory=mkdtempSync(join(tmpdir(),'ogid-news-signal-publication-'));
  const file=join(directory,'fixture.sqlite');
  let app, socket;
  async function start(){
    app=createAppServer({host:'127.0.0.1',port:0,disableBackgroundRefresh:true,
      storage:{enabled:true,businessEnabled:true,databasePath:file},news:{providers:[],rssFeeds:[]},
      market:{enabled:false,historyPersist:false,historyDir:directory,initialTickers:[],tickers:[]},
      awareness:{mode:awarenessMode},agent:{mode:'off'},ai:{provider:'none',mode:'off'}});
    await app.start();
    return app;
  }
  async function client(){
    const messages=[];
    socket=new WebSocket('ws://127.0.0.1:'+app.server.address().port+'/ws');
    socket.on('message',raw=>messages.push(JSON.parse(raw)));
    await once(socket,'open',{signal:AbortSignal.timeout(3000)});
    return messages;
  }
  function status(){
    const db=new Database(file,{readonly:true,fileMustExist:true});
    try{
      const jobs=db.prepare(`SELECT job_id,status,json_extract(job_json,'$.input') AS input FROM acquisition_jobs
        WHERE json_extract(job_json,'$.scope')=? ORDER BY job_id`).all(signalScope.scope);
      return {jobs,measurements:db.prepare("SELECT count(*) FROM pipeline_runs WHERE pipeline_id='signals'").pluck().get(),
        context:db.prepare("SELECT payload_json FROM news_context ORDER BY bucket").pluck().all().map(payload=>JSON.parse(payload)),
        awarenessJobs:db.prepare("SELECT count(*) FROM acquisition_jobs WHERE json_extract(job_json,'$.scope')='research:awareness-events'").pluck().get(),
        stagedAwareness:db.prepare("SELECT count(*) FROM research_awareness_inputs").pluck().get(),
        eventIds:db.prepare("SELECT json_extract(payload_json,'$.sourceEventId') FROM events WHERE json_extract(payload_json,'$.sourceEventId') LIKE 'frame-event-%' ORDER BY 1").pluck().all()};
    }finally{db.close();}
  }
  t.after(async()=>{
    try{socket?.close();await app?.stop();}
    finally{rmSync(directory,{recursive:true,force:true});}
  });
  await start();
  await app.storageManager.request('domain.call',{service:'news',method:'ingest',args:[[
    {id:'before-publication',title:'España analiza el conflicto político y social',
      url:'https://example.org/news-before-signal',publishedAt:new Date().toISOString(),
      provider:'fixture-rss',countryMentions:['ES']}
  ]]});
  const injectSql=sql=>{
    const db=new Database(file,{fileMustExist:true});
    try{db.exec(sql);}
    finally{db.close();}
  };
  return {start,client,status,injectSql,get app(){return app;}};
}

function exposeEvent(app, revision) {
  app.app.locals.awarenessService.getSnapshot=()=>({mode:'visible',revision,recent:[{
    eventId:'frame-event-'+revision,title:'Frame release '+revision,source:{sourceId:'fixture'},
    canonicalUrl:'https://fixture.invalid/frame-'+revision,scheduledAt:new Date().toISOString()
  }],upcoming:[]});
}

test('news remains unpublished when signal admission was rejected before the commit', async t => {
  const f=await fixture(t), app=f.app;
  const before=app.app.locals.socketServer.sync.manifest().resources.news;
  const contextCount=f.status().context.length;
  const request=app.storageManager.request.bind(app.storageManager);
  app.storageManager.request=(op,input,...rest)=>op==='continuation.signalStage'
    ? Promise.reject(temporaryPressure()) : request(op,input,...rest);
  await assert.rejects(app.orchestrator.runNewsCycle('stage-rejected-fixture',{storageOnly:true}),{code:'STORAGE_RESOURCE_PRESSURE'});
  assert.equal(app.app.locals.socketServer.sync.manifest().resources.news,before);
  assert.equal(f.status().context.length,contextCount);
  assert.deepEqual(f.status().jobs,[]);
  assert.equal(f.status().measurements,0);
  await app.stop();
  const report=app.app.locals.shutdownReport.deferredPersistence.cycleContinuations;
  assert.ok(report.some(row=>row.domain==='news'&&row.phase==='signal-admission'&&row.durable===false));
});

test('a visible news revision has a confirmed signal obligation even if the stage ACK is lost and research defers', async t => {
  const f=await fixture(t), app=f.app;
  const messages=await f.client();
  const initial=app.app.locals.socketServer.sync.manifest().resources.news;
  let expected, readReceipt=false;
  const request=app.storageManager.request.bind(app.storageManager);
  app.storageManager.request=async(op,input,...rest)=>{
    const result=await request(op,input,...rest);
    if(op==='continuation.signalStage'){
      expected=input;
      app.orchestrator.stateManager.hydrateMarketState({
        revision:42,quotes:{GD:{price:101,changePct:2,asOf:input.sourceFrame.cutAt}}
      });
      throw Object.assign(Error('SQLite committed, fixture lost stage ACK'),{code:'STORAGE_OUTCOME_UNKNOWN'});
    }
    if(op==='continuation.get' && input.jobId===expected?.jobId)readReceipt=true;
    return result;
  };
  app.orchestrator.researchCycle=async()=>{throw temporaryPressure();};
  await assert.rejects(app.orchestrator.runNewsCycle('research-deferred-fixture',{storageOnly:true}),{code:'STORAGE_RESOURCE_PRESSURE'});
  assert.equal(readReceipt,true);
  const deadline=performance.now()+1500;
  const revision=()=>messages.find(m=>m.type==='state:revision:v2' && m.data.resources.news>initial);
  while(!revision() && performance.now()<deadline) await new Promise(r=>setTimeout(r,10));
  assert.ok(revision());
  const saved=await request('continuation.scope',signalScope);
  assert.equal(saved.jobId,expected.jobId);
  assert.deepEqual(saved.input.sourceFrame,expected.sourceFrame);
  assert.equal(app.orchestrator.stateManager.state.market.revision,42);
  assert.equal(app.orchestrator.stateManager.state.meta.lastRefreshAt,saved.input.sourceFrame.cutAt);
  assert.equal(expected.measurement.values.market,0);
  assert.equal(f.status().measurements,0);
  assert.deepEqual(f.status().context,[expected.newsContext]);

  await app.stop();
  const deferred=app.app.locals.shutdownReport.deferredPersistence.cycleContinuations;
  assert.ok(deferred.some(row=>row.jobId===saved.jobId&&row.durable===true));
  assert.ok(deferred.some(row=>row.phase==='research'&&row.durable===false));
  await f.start();
  const status=f.status();
  assert.equal(status.jobs.length,1);
  assert.equal(status.jobs[0].job_id,saved.jobId);
  assert.equal(status.jobs[0].status,'complete');
  assert.equal(status.measurements,1);
  assert.deepEqual(JSON.parse(status.jobs[0].input).sourceFrame,expected.sourceFrame);
  assert.deepEqual(status.context,[expected.newsContext]);
});

test('source context, research selection and signal admission roll back together if the writer cannot stage the measurement',async t=>{
  const f=await fixture(t,{awarenessMode:'visible'}), app=f.app;
  exposeEvent(app,1);
  const before=f.status();
  const initial=app.app.locals.socketServer.sync.manifest().resources.news;
  f.injectSql(`CREATE TRIGGER reject_news_signal BEFORE INSERT ON runtime_snapshots
    WHEN new.kind='signal-pending:news' BEGIN SELECT RAISE(ABORT,'deterministic fixture rollback'); END`);
  await assert.rejects(app.orchestrator.runNewsCycle('atomic-rollback-fixture',{storageOnly:true}));
  assert.deepEqual(f.status(),before);
  assert.equal(app.app.locals.socketServer.sync.manifest().resources.news,initial);
  f.injectSql("DROP TRIGGER reject_news_signal");
  await app.orchestrator.runNewsCycle('after-rollback-fixture',{storageOnly:true});
  const after=f.status();
  assert.equal(after.context.length,1);
  assert.equal(after.jobs.length,1);
  assert.equal(after.jobs[0].status,'complete');
  assert.equal(after.measurements,1);
  assert.equal(after.awarenessJobs,1);
  assert.equal(after.stagedAwareness,0);
  assert.deepEqual(after.eventIds,['frame-event-1']);
  assert.equal(after.context[0].observedAt,JSON.parse(after.jobs[0].input).cutAt);
});

test('a published news frame recovers its original research selection after ACK loss and pressure',async t=>{
  const f=await fixture(t,{awarenessMode:'visible'}), app=f.app;
  exposeEvent(app,1);
  const messages=await f.client();
  const initial=app.app.locals.socketServer.sync.manifest().resources.news;
  const request=app.storageManager.request.bind(app.storageManager);
  let stage, attempts=0;
  app.storageManager.request=async(op,input,...rest)=>{
    if(op==='continuation.researchAwarenessPage'){
      attempts++;
      throw temporaryPressure();
    }
    const result=await request(op,input,...rest);
    if(op==='continuation.signalStage'){
      stage=result;
      exposeEvent(app,2);
      throw Object.assign(Error('SQLite committed, fixture lost frame ACK'),{code:'STORAGE_OUTCOME_UNKNOWN'});
    }
    return result;
  };
  await assert.rejects(app.orchestrator.runNewsCycle('research-frame-deferred',{storageOnly:true}),
    {code:'STORAGE_RESOURCE_PRESSURE'});
  const deadline=performance.now()+1500;
  while(!messages.some(m=>m.type==='state:revision:v2'&&m.data.resources.news>initial)&&performance.now()<deadline) {
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.ok(messages.some(m=>m.type==='state:revision:v2'&&m.data.resources.news>initial));
  const pending=await request('continuation.scope',{scope:'research:awareness-events'});
  assert.equal(pending.jobId,stage.input.researchAwareness.jobId);
  assert.equal(pending.input.revision,1);
  assert.equal(pending.input.observedAt,stage.input.sourceFrame.cutAt);
  assert.equal(f.status().stagedAwareness,1);
  assert.deepEqual(f.status().eventIds,[]);
  assert.equal(attempts,1);
  const coordinator=app.orchestrator.researchAwareness;
  const retry=coordinator.resume(pending.jobId);
  assert.equal(coordinator.resume(pending.jobId),retry);
  await assert.rejects(retry,{code:'STORAGE_RESOURCE_PRESSURE'});
  assert.equal(attempts,2);
  await app.stop();
  const deferred=app.app.locals.shutdownReport.deferredPersistence.cycleContinuations;
  assert.ok(deferred.some(row=>row.jobId===pending.jobId&&row.durable===true));
  const restarted=await f.start();
  assert.deepEqual(f.status().eventIds,['frame-event-1']);
  assert.equal(f.status().stagedAwareness,0);
  exposeEvent(restarted,2);
  await restarted.orchestrator.runNewsCycle('new-research-selection',{storageOnly:true});
  assert.deepEqual(f.status().eventIds,['frame-event-1','frame-event-2']);
});
