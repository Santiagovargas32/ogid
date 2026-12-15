import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';
import {migrate} from '../storage/migrate.js';
import {OGID_OPERATIONS} from '../contracts/ogidOperations.js';

const root=new URL('../',import.meta.url);
const fixture=file=>fileURLToPath(new URL('fixtures/'+file,import.meta.url));
function legacy(db){
  db.exec(`
    INSERT INTO agent_devices VALUES ('device','fake','fake','lab','a',NULL);
    INSERT INTO agent_sessions VALUES ('session','device','fixture','PRIVATE_DRAFT','a',NULL);
    INSERT INTO agent_messages VALUES ('message','session','assistant','a','{"text":"PRIVATE_DRAFT"}','once');
    INSERT INTO agent_snapshots VALUES ('snapshot','a','lab','{}');
    INSERT INTO agent_jobs(job_id,task,scope,model,prompt_version,idempotency_key,snapshot_id,session_id,
      status,priority,created_at,updated_at,lease_owner,lease_until,input_json)
      VALUES ('queued','brief','lab','fixture','v1','once','snapshot','session','queued',1,'a','a',NULL,NULL,'{}'),
             ('busy','brief','lab','fixture','v1','two','snapshot','session','running',1,'a','a','old',1,'{}');
    INSERT INTO agent_publications VALUES ('publication','busy','snapshot','brief','lab','a','z','visible','{"text":"PRIVATE_DRAFT"}');
    INSERT INTO ai_enrichments VALUES ('legacy','brief','h','pending','a','{"text":"PRIVATE_DRAFT"}');
    INSERT INTO runtime_snapshots VALUES ('ai','a','{"text":"PRIVATE_DRAFT"}'),('model-catalog','a','{}');
    INSERT INTO pipeline_stage_state VALUES ('ai','running','a','{}');
  `);
}
function ledger(db){
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name GLOB 'agent_*' OR name='ai_enrichments') ORDER BY name").pluck().all();
  return {tables:Object.fromEntries(tables.map(name=>[name,db.prepare('SELECT * FROM '+name+' ORDER BY rowid').all()])),
    snapshots:db.prepare("SELECT * FROM runtime_snapshots WHERE kind IN ('ai','model-catalog')").all(),
    stages:db.prepare("SELECT * FROM pipeline_stage_state WHERE stage_id='ai'").all(),
    reviews:db.prepare('SELECT * FROM situation_requests').all()};
}

test('editorial server and SQLite workers ingest, review, retry and restart without inference or discovery',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ogid-editorial-only-')),file=join(dir,'fixture.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const observed=[],iso=new Date().toISOString();
  const endpoint=createServer((req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    observed.push(url.pathname);
    if(url.pathname!=='/v2/everything')return res.writeHead(404).end();
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({status:'ok',totalResults:1,
      articles:[{source:{name:'Reuters'},title:'Missile strike in Kyiv',description:'Officials report damage in Ukraine',
        publishedAt:iso,url:'https://reuters.com/fixture'}]}));
  });
  endpoint.listen(0,'127.0.0.1');await once(endpoint,'listening');
  t.after(()=>endpoint.close());
  const open=()=>{
    const db=new Database(file);db.pragma('journal_mode=WAL');db.pragma('synchronous=FULL');return db;
  };
  const blank=open();
  try{migrate(blank);}finally{blank.close();}
  const port=String(endpoint.address().port),base='http://127.0.0.1:'+port+'/forbidden';
  const empty=join(dir,'empty-path'),models=join(dir,'absent-models');
  mkdirSync(empty);
  let before;
  for(let pass=0;pass<2;pass++){
    const trace=join(dir,'trace-'+pass);
    const env={PATH:empty,HOME:dir,TMPDIR:dir,NODE_ENV:'test',PROBE_LOG:trace,PROBE_MODELS:models,PROBE_DB:file,
      PROBE_NEWS_PORT:port,...(pass?{AGENT_MODE:'visible',AGENT_ENABLED:'1',AI_ENABLED:'true',NVIDIA_API_KEY:'fake',
        NVIDIA_BASE_URL:base,OGID_OPENCODE_ENABLED:'1',AGENT_BROKER_ENABLED:'1',AGENT_WORKER_ENABLED:'1',
        OPENCODE_BASE_URL:base,LLAMACPP_BASE_URL:base,LLAMACPP_MODEL:models,AGENT_MODEL_DIR:models}: {})};
    const {stdout}=await promisify(execFile)(process.execPath,[
      '--import',fixture('editorialProbe.mjs'),fixture('isolatedEditorial.mjs')
    ],{env,timeout:30000,cwd:dir});
    const attempts=readFileSync(trace,'utf8').trim().split('\n');
    assert.equal(attempts[0],'main');
    assert.equal(attempts.length,5);
    assert.deepEqual(attempts.slice(1).filter(k=>k!=='worker'),[]);
    assert.deepEqual(observed,Array(pass+1).fill('/v2/everything'));
    t.diagnostic(stdout.split('\n').find(row=>row.startsWith('IDLE '))+' probes='+attempts.length);
    const db=open();
    try{
      assert.equal(db.prepare('SELECT count(*) n FROM articles').get().n,1);
      assert.equal(db.prepare('SELECT count(*) n FROM situation_requests').get().n,1);
      if(!pass){
        assert.ok(Object.values(ledger(db).tables).every(rows=>rows.length===0));
        legacy(db);
        before=ledger(db);
        const sizes=db.prepare("SELECT m.type,sum(s.pgsize) bytes FROM dbstat s JOIN sqlite_master m ON s.name=m.name WHERE m.tbl_name GLOB 'agent_*' OR m.tbl_name='ai_enrichments' GROUP BY m.type").all();
        t.diagnostic('Legacy ledger '+JSON.stringify(sizes));
      }else{
        assert.deepEqual(ledger(db),before);
        assert.equal(db.prepare("SELECT count(*) n FROM articles WHERE payload_json LIKE '%PRIVATE_DRAFT%'").get().n,0);
      }
      assert.deepEqual(db.pragma('foreign_key_check'),[]);
    }finally{db.close();}
  }
});

test('both lockfiles, route registry and templates exclude inference packages and controls',()=>{
  for(const name of ['package-lock.json','../integrations/ogid-mcp/package-lock.json']){
    const packages=Object.keys(JSON.parse(readFileSync(new URL(name,root),'utf8')).packages);
    assert.deepEqual(packages.filter(name=>/node_modules\/(?:openai|@anthropic-ai|@ai-sdk|ollama|node-llama-cpp|@opencode-ai|langchain|@huggingface|onnxruntime|@nvidia)/i.test(name)),[]);
  }
  assert.doesNotMatch(JSON.stringify(OGID_OPERATIONS),/agent|\/ai\/|inference|chat|models/i);
  assert.doesNotMatch(readFileSync(new URL('.env.example',root),'utf8'),/AGENT_|OPENCODE|LLAMA|NVIDIA|AI_/);
});
