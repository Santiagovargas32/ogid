import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import http from 'node:http';
import WebSocket from 'ws';
import {localRadar} from '../localRadar.js';
import {createAppServer} from '../editorialServer.js';

const radar={OGID_RADAR_RSS:'1',OGID_RADAR_AWARENESS:'1'};
test('LAN requires two distinct explicit private addresses, only for the live radar',()=>{
  const env={...radar,OGID_RADAR_LAN_HOST:'192.168.10.2',OGID_RADAR_LAN_CLIENT:'192.168.10.3'};
  assert.equal(localRadar(radar).lan,undefined);
  assert.equal(localRadar({...env,NODE_ENV:'test'}).lan,undefined);
  assert.equal(localRadar({...env,OGID_RADAR_RSS:'0'}).lan,undefined);
  assert.deepEqual(localRadar(env).lan,{host:'192.168.10.2',client:'192.168.10.3',admin:false});
  assert.equal(localRadar({...env,OGID_RADAR_LAN_ADMIN:'1'}).lan.admin,true);
  assert.equal(localRadar({...radar,OGID_RADAR_LAN_ADMIN:'1'}).lan,undefined);
  for(const key of ['OGID_RADAR_LAN_HOST','OGID_RADAR_LAN_CLIENT']){
    for (const bad of ['',undefined,'0.0.0.0','::','127.0.0.1','100.100.100.100','10.1.1.0/24','172.32.0.1','10.0.0.2,10.0.0.3'])
      assert.throws(()=>localRadar({...env,[key]:bad}),/private IPv4/);
  }
  assert.throws(()=>localRadar({...env,OGID_RADAR_LAN_CLIENT:env.OGID_RADAR_LAN_HOST}),/distinct/);
});

// Separate loopback addresses exercise the real TCP peer checks without opening a LAN port.
const host='127.0.0.2',client='127.0.0.3',other='127.0.0.4';
function request(port,path,options={}) {
  return new Promise((resolve,reject)=>{
    const req=http.request({host,port,path,localAddress:client,agent:false,...options},res=>{
      let body='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{body+=chunk;});
      res.on('end',()=>resolve({status:res.statusCode,body}));
    });
    req.on('error',reject);
    req.end();
  });
}

async function startFixture(t,admin=false) {
  const dir=mkdtempSync(join(tmpdir(),'ogid-lan-'));
  const options=localRadar(radar);
  const runtime=createAppServer({...options,port:0,lan:{host,client,admin},disableBackgroundRefresh:true,
    security:{adminApiToken:'test-only'},news:{...options.news,providers:[]},
    storage:{...options.storage,enabled:true,businessEnabled:true,databasePath:join(dir,'fixture.sqlite')}});
  t.after(async()=>{await runtime.stop();rmSync(dir,{recursive:true,force:true});});
  await runtime.start();
  return runtime;
}

test('only the configured peer can read Dashboard assets, feeds and live revisions',async t=>{
  const runtime=await startFixture(t);
  const {port}=runtime.server.address();
  const local='http://127.0.0.1:'+port,origin='http://'+host+':'+port;
  assert.equal((await fetch(local+'/admin')).status,200);
  assert.match(await (await fetch(local)).text(),/href="\/admin"/);
  const page=await request(port,'/');
  assert.equal(page.status,200);
  assert.doesNotMatch(page.body,/href="\/admin"/);
  const paths=[...page.body.matchAll(/(?:src|href)="(\/[^"]*)"/g)].map(m=>m[1]);
  for(const path of new Set([...paths,'/js/api.js','/js/awareness.js','/js/map.js','/js/radarCountries.js',
    '/js/websocket.js','/js/intelligence.js','/api/world/summary?hours=24&limit=10&page=2',
    '/api/world/comparison?country=ES&year=2025','/vendor/ibm-plex-mono-400.woff2','/vendor/countries-110m.json','/assets/news-placeholder.svg',
    '/js/editorialProfiles.js','/api/situations?limit=50&maxBytes=196608&profile=crypto',
    '/api/situations?limit=50&maxBytes=196608','/api/intel/news','/api/intel/awareness-snapshot?domain=geopolitical,security&limit=100'])){
    const response=await request(port,path,{headers:{origin}});
    assert.equal(response.status,200,path);
    if(path.startsWith('/api/')) assert.equal(JSON.parse(response.body).ok,true);
  }
  for(const path of ['/admin','/api/admin/review-queue?limit=10','/api/world/summary?force=1','/js/admin.js','/js/resourceView.js','/api/health','/api/admin/history',
    '/api/situations?limit=50&maxBytes=196608&profile=crypto&force=1',
    '/api/situations','/api/situations/status','/api/situations?limit=50&maxBytes=196608&force=1',
    '/api/situations/incident-12121212-1234-1234-1234-123456789012/revisions?limit=20','/api/intel/news?force=1','/api/intel/awareness-snapshot?force=1','/api/intel/sync','/vendor/../admin'])
    assert.equal((await request(port,path)).status,403,path);
  for(const headers of [{host:'localhost:'+port},{origin:local},{'sec-fetch-site':'cross-site'},
    {'x-forwarded-for':client},{authorization:'Bearer test-only'},{'x-ogid-mcp-operation':'test'}])
    assert.equal((await request(port,'/',{headers})).status,403);
  assert.equal((await request(port,'/api/intel/news',{method:'POST'})).status,403);
  await assert.rejects(request(port,'/',{localAddress:other,headers:{'x-forwarded-for':client}}),{code:'ECONNRESET'});

  const wsUrl='ws://'+host+':'+port+'/ws';
  for(const input of [{origin:local},{origin:undefined},{localAddress:other},{headers:{'x-forwarded-for':client}}]){
    const rejected=new WebSocket(wsUrl,{origin,localAddress:client,...input});
    await assert.rejects(once(rejected,'open'),{code:'ECONNRESET'});
  }
  const ws=new WebSocket(wsUrl,{origin,localAddress:client});
  const message=async()=>JSON.parse((await once(ws,'message',{signal:AbortSignal.timeout(3000)}))[0]);
  try {
    const ready=await message();
    assert.equal(ready.type,'ws:ready:v2');
    assert.deepEqual(Object.keys(ready.data.resources).sort(),['awareness','meta','news']);
    const {socketServer,stateManager}=runtime.app.locals;
    const next=message();
    socketServer.broadcast('storage:sample:v1',{secret:true});
    socketServer.broadcast('error',{message:'private'});
    stateManager.setAwareness({count:42});
    socketServer.broadcast('awareness:update:v1',{});
    const change=await next;
    assert.equal(change.type,'state:revision:v2');
    assert.ok(change.data.resources.awareness>ready.data.resources.awareness);
  } finally {ws.terminate();}
  await runtime.stop();
  await assert.rejects(request(port,'/'),{code:'ECONNREFUSED'});
});

test('opt-in LAN Admin serves the actual read views and metrics to the same peer only',async t=>{
  const runtime=await startFixture(t,true);
  const {port}=runtime.server.address();
  const origin='http://'+host+':'+port;
  assert.match((await request(port,'/')).body,/href="\/admin"/);
  const admin=await request(port,'/admin');
  assert.equal(admin.status,200);
  assert.match(admin.body,/server-summary-body/);
  for(const path of ['/js/admin.js','/js/resourceView.js','/api/health','/api/admin/api-limits',
    '/api/admin/review-queue?limit=10','/api/admin/news-raw?dataset=intel&page=1&pageSize=100',
    '/api/admin/news-raw?dataset=rss-aggregate&page=2&pageSize=100']){
    const response=await request(port,path,{headers:{origin}});
    assert.equal(response.status,200,path);
    if(path.startsWith('/api/')) assert.equal(JSON.parse(response.body).ok,true);
    if(path==='/api/health') assert.ok(JSON.parse(response.body).data.storage.worker);
  }
  for(const path of ['/api/admin/history','/api/admin/pipeline-status','/api/health?force=1',
    '/api/admin/news-raw?dataset=intel&page=1&pageSize=100&force=1','/api/admin/news-raw?dataset=intel&page=0&pageSize=100'])
    assert.equal((await request(port,path)).status,403,path);
  for(const path of ['/admin','/api/health','/api/admin/api-limits','/api/intel/refresh','/api/admin/review-queue?limit=10','/api/admin/situations/review']){
    assert.equal((await request(port,path,{method:'POST'})).status,403);
    await assert.rejects(request(port,path,{localAddress:other}),{code:'ECONNRESET'});
  }
  const wsUrl='ws://'+host+':'+port+'/ws';
  const rejected=new WebSocket(wsUrl,{origin,localAddress:other});
  await assert.rejects(once(rejected,'open'),{code:'ECONNRESET'});
  const ws=new WebSocket(wsUrl,{origin,localAddress:client});
  const message=async()=>JSON.parse((await once(ws,'message',{signal:AbortSignal.timeout(3000)}))[0]);
  try {
    assert.equal((await message()).type,'ws:ready:v2');
    const next=message();
    runtime.app.locals.socketServer.broadcast('error',{message:'private'});
    runtime.app.locals.socketServer.broadcast('storage:sample:v1',{volumes:{SSD:{sampledAt:1}}});
    assert.equal((await next).type,'storage:sample:v1');
  } finally {ws.terminate();}
});
