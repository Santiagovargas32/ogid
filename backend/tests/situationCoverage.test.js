import test from 'node:test';
import assert from 'node:assert/strict';
import {compareWindows,assessHistory} from '../services/situations/coverage.js';

test('coverage separates versions, publications, publishers and origins without inferring independence',()=>{
  const wire={title:'Port closed',modality:'reported',originChainId:'wire'};
  const rows=Array.from({length:10},(_,i)=>({...wire,publisherId:'p'+i,sequence:i+1,
    sourceChange:{stream:'news',sourceId:'n'+i}}));
  rows.push({...rows[0],sequence:11,modality:'negated'});
  rows.push({...rows[1],sequence:12,editorialChange:'resolved'});
  rows.push({...rows[2],sequence:13,publicationStatus:'withdrawn',originChainId:'private',publisherId:'private'});
  const {sample,trend}=assessHistory(rows,true);
  assert.deepEqual([sample.visible,sample.publications,sample.identifiedPublishers,sample.documentedOrigins,sample.independentOrigins],
    [12,10,10,1,null]);
  assert.deepEqual(sample.denials,[11]);
  assert.deepEqual(sample.resolutions,[12]);
  assert.equal(sample.partial,true);
  assert.equal(trend.direction,'insufficient');
});

for(const hours of [6,24])test('coverage and distinct supported transitions constrain the '+hours+'h comparison',()=>{
  const end=Date.parse('2026-06-30T12:00:00Z');
  const current={hours,end,cohort:'maritime:area:en:sources-v1',coverage:.8,events:[]};
  const history=Array.from({length:14},(_,n)=>({...current,end:end-(n+1)*86400000}));
  const signal={id:'port',at:end-1000,transition:'escalation',supported:true,evidence:'notice'};
  const restored={...signal,transition:'resolution'};
  const compare=(events,patch={},rows=history)=>compareWindows({...current,events,...patch},rows);
  assert.equal(compare([signal,signal]).rising,1);
  assert.equal(compare([signal]).direction,'increase');
  assert.equal(compare([restored]).direction,'decrease');
  assert.equal(compare([signal,restored]).direction,'mixed');
  assert.equal(compare([{...signal,at:end+1},{...signal,supported:false},{...signal,withdrawn:true}]).direction,'stable');
  for(const patch of [{coverage:.79},{gap:true},{cohort:'other'}])
    assert.equal(compare([restored],patch).direction,'insufficient');
  assert.equal(compare([signal],{},[...history.slice(1),history[1]]).direction,'insufficient');
  assert.equal(compare([],{},history.map(w=>({...w,events:[{...signal,at:w.end}]}))).direction,'insufficient');
});
