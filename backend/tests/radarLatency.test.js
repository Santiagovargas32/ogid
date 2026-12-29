import test from 'node:test';
import assert from 'node:assert/strict';
import {RadarLatency,cohortOf} from '../services/radarLatency.js';

test('latency uses the first confirmed revision and a real dashboard receipt',()=>{
  let now=100000000;
  const stats=new RadarLatency(()=>now);
  const event={id:'a',source:'rss-one',published:now-600000,received:now-250,committed:now,cohort:'regular'};
  stats.record([event,{...event,id:'b',published:null},{...event,id:'c',published:now+1},
    {...event,id:'d',cohort:'initial',published:1},{...event,id:'e',cohort:'recovery'}]);
  stats.published([{id:'a'}],7);
  now+=120;
  stats.rendered(6,['a']);
  assert.equal(stats.snapshot().regular.panel.n,0);
  stats.rendered(7,['x','a']);
  now+=100;
  stats.rendered(7,['a']);
  const report=stats.snapshot();
  assert.equal(report.regular.n,3);
  assert.equal(report.regular.invalid,2);
  assert.equal(report.regular.under15,1);
  assert.equal(report.regular.publication.p95,599750);
  assert.equal(report.regular.commit.p50,250);
  assert.equal(report.regular.panel.p95,120);
  assert.equal(report.initial.overDay,1);
  assert.equal(report.recovery.n,1);
  assert.equal(report.sources['rss-one'].regular.total.p95,120);
  assert.equal(cohortOf({},now,900000),'initial');
  assert.equal(cohortOf({lastSuccessAt:now-1810000},now,900000),'recovery');
  assert.equal(cohortOf({lastSuccessAt:now-960000},now,900000),'regular');
});

test('a later cut can acknowledge a delayed render while preserving the original notice',()=>{
  let now=100;
  const stats=new RadarLatency(()=>now);
  stats.record([{id:'delayed',source:'rss',received:50,committed:80,cohort:'regular'}]);
  stats.published([{id:'delayed'}],3);
  now=160;
  stats.published([],4);
  stats.rendered(4,['delayed']);
  assert.equal(stats.snapshot().regular.panel.n,0);
  stats.published([{id:'delayed'}],5);
  stats.rendered(3,['delayed']);
  assert.equal(stats.snapshot().regular.panel.n,0);
  now=210;
  stats.rendered(5,['delayed']);
  now=300;
  stats.rendered(5,['delayed']);
  const {panel,notice,total}=stats.snapshot().regular;
  assert.deepEqual([notice.p95,panel.p95,total.p95],[20,110,130]);
});
