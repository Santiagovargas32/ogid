// Read-only acceptance check for an already running "npm start -- --demo-local".
// Never launch a server, open an operational database or follow redirects.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {generationCards,resourceCards} from '../../frontend/js/resourceView.js';

const origin='http://127.0.0.1:3097';
const signal=AbortSignal.timeout(8000);
const get=path=>fetch(origin+path,{signal,redirect:'error'});
const health=async()=>{
  const {data}=await (await get('/api/health')).json();
  assert.equal(data.demo,true,'Expected the isolated demo');
  assert.equal(data.storage.synchronous,2);
  assert.equal(data.storage.resourcePressure.enabled,true);
  assert.equal(data.storage.databasePath,undefined);
  assert.equal(resourceCards(data.storage).length,4);
  return data;
};
const before=await health();
if(process.argv.includes('--ensayo-copia')){
  let state=before.storage;
  while (!state.generation?.restored && !state.generation?.deferred && !signal.aborted){
    await delay(100);
    state=(await health()).storage;
  }
  assert.equal(state.generation?.target,'tmpfs');
  assert.equal(state.volumes.LAB.type,'tmpfs');
  assert.equal(state.generation.deferred,null);
  for(const key of ['created','verified','restored']){
    assert.equal(state.generation[key].id,'demo');
    assert.ok(Number.isFinite(state.generation[key].durationMs));
  }
  assert.ok(generationCards(state).every(card=>card.title.includes('ensayo tmpfs')));
  const again=await health();
  assert.deepEqual(again.storage.generation.created,state.generation.created);
  assert.equal(again.storage.volumes.LAB.pendingBytes,0);
  assert.equal(again.storage.resourcePressure.heavyActive,0);
}
await delay(1500);
assert.ok((await health()).storage.volumes.SSD.sampledAt>before.storage.volumes.SSD.sampledAt);
for(const path of ['/','/admin']){
  const page=await get(path);
  assert.match(page.headers.get('content-security-policy'),/default-src 'none'/);
  const html=await page.text();
  assert.match(html,/Demostración local/);
  assert.match(html,path==='/' ? /Geopolitical Map[\s\S]*Live News Feed/ : /Server Summary/);
  assert.doesNotMatch(html,path==='/' ? /Server Summary/ : /id="hotspot-map"/);
  assert.doesNotMatch(html,/https?:\/\/|Market Quotes|Choose instruments|agent-|demo\.html/i);
}
assert.equal((await get('/api/market/watchlist')).status,404);
assert.equal((await get('/.env')).status,404);
const {data:news}=await (await get('/api/demo/news')).json();
assert.equal(news.length,12);
assert.ok(news.every(row=>row.synthetic));
assert.equal(news.reduce((total,row)=>total+row.revision,0),13);
assert.equal(news.filter(row=>row.replica && row.citedOrigin==='Agencia A').length,9);
assert.equal(news.flatMap(row=>row.versions).length,13);
const agency=news.find(row=>row.publisherName==='Agencia A');
assert.deepEqual(agency.versions.map(v=>[v.number,v.reason,v.editorialAt,v.observedAt]),[
  [1,'initial','2026-10-12T08:00:00.000Z','2026-10-12T08:00:02.000Z'],
  [2,'correction','2026-10-12T09:05:00.000Z','2026-10-12T09:05:02.000Z']
]);
assert.equal(agency.versions[0].title,'Red Sea port closed according to agency A');
assert.equal(agency.versions[1].title,'Correction by agency A: port open with delays');
for (const path of ['/api/agent/v1/brief','/api/market/quotes','/demo.html','/api/news/search','/node_modules/leaflet/package.json']) {
  assert.equal((await get(path)).status,404);
}
assert.equal((await get('/?escenario=unknown')).status,400);
assert.equal((await get('/api/demo/news?escenario=mapa&escenario=otro')).status,400);
assert.equal((await fetch(origin+'/admin',{signal,headers:{Origin:'https://example.org'}})).status,403);
assert.equal((await fetch(origin+'/api/demo/news',{signal,method:'POST'})).status,403);
assert.ok(news.every(row=>!row.place));
const {data:map}=await (await get('/api/demo/news?escenario=mapa')).json();
assert.equal(map.length,5);
assert.ok(map.every(row=>row.synthetic&&!news.some(other=>other.id===row.id)));
const points=map.filter(row=>row.place?.precision==='exercise-point');
assert.equal(new Set(points.map(row=>row.place.id)).size,2);
assert.equal(points.length,3);
assert.ok(points.every(row=>row.place.evidence));
assert.ok(map.some(row=>!row.place));
assert.ok(map.some(row=>row.place?.precision==='ambiguous' && !('lat' in row.place)));
assert.deepEqual((await (await get('/api/demo/news')).json()).data,news);
const readers=[];
try{
  for(let i=0;i<2;i++){
    const ws=new WebSocket('ws://127.0.0.1:3097/ws');
    readers.push(ws);
    const [frame]=await once(ws,'message',{signal});
    assert.equal(JSON.parse(frame.data).type,'ws:ready:v2');
  }
  assert.ok((await health()).websocketClients>=2);
  const samples=await Promise.all(readers.map(async ws=>{
    for(;;) {
      const [frame]=await once(ws,'message',{signal});
      const {type,data}=JSON.parse(frame.data);
      if(type==='storage:sample:v1')return data.volumes;
    }
  }));
  assert.deepEqual(samples[0],samples[1]);
  assert.ok(samples[0].SSD.sampledAt>before.storage.volumes.SSD.sampledAt);
  console.log('OGID local · 12 publicaciones ficticias · 13 versiones · FULL · 2 lectores · 2 focos de prueba · Server Summary activo');
}finally{
  for(const ws of readers)ws.close();
}

const at=(await health()).storage.volumes.SSD.sampledAt;
await delay(1450);
assert.ok((await health()).storage.volumes.SSD.sampledAt>at);
