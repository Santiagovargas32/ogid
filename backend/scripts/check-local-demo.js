// Read-only acceptance check for an already running "npm start -- --demo-local".
// Never launch a server, open an operational database or follow redirects.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {resourceCards} from '../../frontend/js/resourceView.js';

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
await delay(1500);
assert.ok((await health()).storage.volumes.SSD.sampledAt>before.storage.volumes.SSD.sampledAt);
for(const path of ['/','/admin']){
  const page=await get(path);
  assert.match(page.headers.get('content-security-policy'),/default-src 'none'/);
  assert.match(await page.text(),/Demostración local/);
}
assert.equal((await get('/api/market/watchlist')).status,404);
assert.equal((await get('/.env')).status,404);
const {data:news}=await (await get('/api/demo/news')).json();
assert.equal(news.length,12);
assert.ok(news.every(row=>row.synthetic));
assert.equal(news.reduce((total,row)=>total+row.revision,0),13);
const readers=[];
try{
  for(let i=0;i<2;i++){
    const ws=new WebSocket('ws://127.0.0.1:3097/ws');
    readers.push(ws);
    const [frame]=await once(ws,'message',{signal});
    assert.equal(JSON.parse(frame.data).type,'ws:ready:v2');
  }
  assert.ok((await health()).websocketClients>=2);
  console.log('OGID local · 12 publicaciones ficticias · 13 versiones · FULL · 2 lectores · Estado activo');
}finally{
  for(const ws of readers)ws.close();
}
