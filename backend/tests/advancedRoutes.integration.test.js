import test from 'node:test';
import assert from 'node:assert/strict';
import {editorialFixture,publication} from './fixtures/editorial.js';

test('bounded editorial intelligence and no points derived from country mentions or demo layers',async t=>{
  const {get,runtime}=await editorialFixture(t);
  await runtime.app.locals.business.news.ingest([publication()]);
  for(const path of ['/api/map/config','/api/map/layers?layers=conflicts,cyber_incidents','/?escenario=mapa']){
    assert.equal((await get(path)).status,path.startsWith('/api/')?404:400);
  }
  for(const [path,key] of [['news/aggregate?limit=20','items'],['country-instability','ranking'],['intel/hotspots-v2','hotspots'],['intel/anomalies','items']]){
    const response=await get('/api/'+path);
    assert.equal(response.status,200);
    const {data,ok}=await response.json();assert.equal(ok,true);
    assert.ok(Array.isArray(data[key]));
    if(key==='hotspots')assert.deepEqual(data[key],[]);
    if(key==='ranking')assert.ok(data[key].length>0);
    if(path.startsWith('news'))assert.equal(data.items.length,1);
  }
});
