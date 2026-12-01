import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import Database from 'better-sqlite3';
import {createAppServer, readConfig} from '../server.js';
import {createReadClient} from '../../integrations/ogid-mcp/src/client.js';
import {loadConfig} from '../../integrations/ogid-mcp/src/config.js';

const capability='market-conditions-v1';
const token='fixture-outlook-policy-authorized';
const adminToken='fixture-outlook-policy-admin';
const options={windowMin:60,countries:['US'],anchor:'last-close'};

function writePolicy(file, mode) {
  writeFileSync(file, JSON.stringify({version:1,capabilities:{[capability]:mode}}));
}

test('the persistent outlook policy rejects unknown capabilities and invalid versions', t=>{
  const dir=mkdtempSync(join(tmpdir(),'ogid-outlook-config-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const calculationPolicyFile=join(dir,'policy.json');
  const read=()=>readConfig({calculationPolicyFile}).calculationExecution;
  writePolicy(calculationPolicyFile,'on-demand');
  assert.equal(read().capabilities[capability],'on-demand');
  writeFileSync(calculationPolicyFile,JSON.stringify({version:2,capabilities:{[capability]:'continuous'}}));
  assert.throws(read,{code:'CALCULATION_EXECUTION_POLICY_INVALID'});
  writeFileSync(calculationPolicyFile,JSON.stringify({version:1,capabilities:{'unknown-v1':'on-demand'}}));
  assert.throws(read,{code:'CALCULATION_EXECUTION_POLICY_INVALID'});
});

test('outlook triggers switch to stored HTTP and MCP reads, survive restart, and reverse', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ogid-outlook-policy-'));
  const calculationPolicyFile=join(dir,'policy.json');
  const databasePath=join(dir,'fixtures.sqlite');
  let runtime;
  t.after(async()=>{try{await runtime?.stop();}finally{rmSync(dir,{recursive:true,force:true});}});
  const observed=[];
  const measurements=[];
  const writer=async()=> (await runtime.storageManager.request('storage.status')).committedWrites.total;
  async function measure(phase, action) {
    const before=await writer(), started=performance.now(), cpu=process.cpuUsage();
    const result=await action();
    const wallMs=performance.now()-started, cpuMicros=process.cpuUsage(cpu);
    const after=await writer();
    const logical=Object.fromEntries(['transactions','statements','bindingBytes'].map(k=>[k,after[k]-before[k]]));
    measurements.push({phase,wallMs,cpuMicros,logical});
    return {result,logical};
  }
  const noWrites={transactions:0,statements:0,bindingBytes:0};
  async function connect(mode) {
    await runtime?.stop();
    writePolicy(calculationPolicyFile,mode);
    runtime=createAppServer({
      host:'127.0.0.1',port:0,calculationPolicyFile,disableBackgroundRefresh:true,
      storage:{enabled:true,businessEnabled:true,databasePath},news:{providers:[],rssFeeds:[]},
      market:{provider:'',historyPersist:false,historyDir:dir,initialTickers:['GD','BA'],tickers:['GD','BA']},
      awareness:{mode:'off'},agent:{mode:'off'},ai:{provider:'none',mode:'off'},
      security:{allowLocalAdmin:false,adminApiToken:adminToken},mcpOperatorCredentials:[{token,scopes:['intel:refresh']}]
    });
    await runtime.start();
    const base='http://127.0.0.1:'+runtime.server.address().port;
    const service=runtime.app.locals.marketConditionsService;
    const calculate=service.getSnapshot.bind(service);
    const count={mode,triggered:0};
    observed.push(count);
    service.getSnapshot=async (...args)=>{
      count.triggered++;
      return calculate(...args);
    };
    return {
      async read(extra='',admin=false){
        const headers=admin?{authorization:'Bearer '+adminToken}:{};
        const res=await fetch(base+'/api/market/conditions?windowMin=60&countries=US&anchor=last-close'+extra,{headers});
        return {http:res.status,...await res.json()};
      },
      async mcp() {
        const client=createReadClient(loadConfig({OGID_BASE_URL:base,OGID_INSTRUMENT_AUTH:'runtime'}));
        return client.operation('market.conditions',options);
      },
      async request(){
        const res=await fetch(base+'/api/market/conditions/requests',{method:'POST',
          headers:{'Content-Type':'application/json','X-OGID-MCP-Operation':'market.conditions.request',
                   authorization:'Bearer '+token},
          body:JSON.stringify({...options,requestId:'outlook-policy-result-01'})});
        assert.ok([200,202].includes(res.status));
        return (await res.json()).data;
      }
    };
  }
  function analyticalRows() {
    const db=new Database(databasePath,{readonly:true,fileMustExist:true});
    try {
      return {
        events:db.prepare("SELECT COUNT(*) FROM analysis_runs WHERE kind GLOB 'conditions.*'").pluck().get(),
        jobs:db.prepare("SELECT COUNT(*) FROM analysis_jobs WHERE method_version=?").pluck().get(capability),
        receipts:db.prepare("SELECT COUNT(*) FROM storage_commands WHERE operation='conditions.explicitSnapshot'").pluck().get()
      };
    } finally {db.close();}
  }

  let fixture=await connect('continuous');
  const opening=await measure('A1 legacy opening',()=>fixture.read());
  const legacy=opening.result;
  assert.equal(legacy.http,200);
  assert.equal(legacy.data.anchor,'last-close');
  assert.equal(legacy.data.lifecycle,undefined);
  assert.equal(observed[0].triggered,1);
  assert.ok(opening.logical.transactions>0);
  const old=analyticalRows();
  assert.ok(old.events>=1);

  fixture=await connect('on-demand');
  const cold=await measure('B1 cold HTTP and MCP',async()=> ({
    http:await fixture.read(),mcp:await fixture.mcp()
  }));
  const empty=cold.result.http;
  assert.equal(empty.data.lifecycle.status,'not-calculated');
  assert.equal(empty.data.generatedAt,null);
  assert.equal(cold.result.mcp.lifecycle.status,'not-calculated');
  assert.deepEqual(cold.logical,noWrites);
  assert.equal((await fixture.read('&force=true')).http,401);
  assert.equal((await fixture.read('&force=true',true)).http,404);
  assert.deepEqual(analyticalRows(),old);
  assert.equal(observed[1].triggered,0);

  const explicit=await measure('B1 explicit admission and publish',async()=>{
    const receipt=await fixture.request();
    await runtime.storageManager.advancedCoordinator.tasks.get(receipt.jobId);
    return receipt;
  });
  const first=explicit.result;
  assert.ok(explicit.logical.transactions>0);
  const stored=(await fixture.read()).data;
  assert.equal(stored.lifecycle.status,'ready');
  assert.deepEqual(stored.lifecycle.calculatedRevision,first.requestedRevision);
  assert.deepEqual(stored.symbols.map(x=>x.instrumentId),legacy.data.symbols.map(x=>x.instrumentId));
  const calculated=analyticalRows();
  assert.deepEqual(calculated,{events:old.events+1,jobs:1,receipts:1});

  fixture=await connect('on-demand');
  const replay=await measure('B2 stored HTTP and MCP plus exact request replay',async()=>({
    http:await fixture.read(),mcp:await fixture.mcp(),request:await fixture.request()
  }));
  const reopened=replay.result.http.data;
  assert.equal(reopened.lifecycle.availableRevision,stored.lifecycle.availableRevision);
  assert.equal(reopened.generatedAt,stored.generatedAt);
  assert.equal(replay.result.mcp.lifecycle.availableRevision,stored.lifecycle.availableRevision);
  assert.equal(replay.result.request.jobId,first.jobId);
  assert.deepEqual(replay.logical,noWrites);
  assert.deepEqual(analyticalRows(),calculated);
  assert.equal(observed[2].triggered,0);

  fixture=await connect('continuous');
  assert.equal((await measure('A2 restored legacy opening',()=>fixture.read())).result.data.lifecycle,undefined);
  assert.equal(observed[3].triggered,1);
  assert.equal(analyticalRows().jobs,calculated.jobs);
  t.diagnostic(JSON.stringify({profile:'two instruments, same fixture DB, bounded loopback, IA off, writer logical counters',measurements}));
});
