import test from 'node:test';
import assert from 'node:assert/strict';
import {pressureError} from '../storage/resourceAdmission.js';
import {resourcePressureDetails} from '../utils/resourcePressureDetails.js';
import {createReadClient} from '../../integrations/ogid-mcp/src/client.js';
import {loadConfig} from '../../integrations/ogid-mcp/src/config.js';
import {executeTool,toolDefinitions} from '../../integrations/ogid-mcp/src/tools.js';

const sample={state:'degraded',critical:true,reason:'io-pressure',availableBytes:2147483648,memoryFull:1.5,ioFull:54,sampledAt:100000,ageMs:0,apiKey:'PRIVATE',path:'/private/secret'};
test('pressure diagnostics survive HTTP and MCP receipt without reflecting private error fields',async()=>{
 const failure=pressureError(sample);assert.equal(failure.details.notExecuted,true);
 let reads=0;const response=async()=>{reads++;return Response.json({error:{code:failure.code,details:{...failure.details,apiKey:'PRIVATE'}}},{status:503});};
 const config=loadConfig({}),mcp=createReadClient(config,response);
 const tool=toolDefinitions(config,mcp).find(t=>t.name==='ogid_get_news');
 const envelope=await executeTool(tool,{},config);
 assert.equal(reads,2,'keep the existing single read retry');
 assert.equal(envelope.isError,true);
 const durable=envelope.structuredContent.error.details;
 assert.equal(durable.availableBytes,2147483648);
 assert.equal(durable.ioFull,54);
 assert.equal(JSON.stringify(durable).includes('PRIVATE'),false);
 assert.equal(JSON.stringify(durable).includes('/private'),false);
});
test('untrusted pressure fields never become metric values or oversized reasons',()=>{
 const receipt=resourcePressureDetails({state:'made-up',critical:'true',reason:'x'.repeat(100000),ioFull:Infinity,memoryFull:101,availableBytes:-1,notExecuted:true});
 assert.deepEqual(receipt,{notExecuted:true});
});
