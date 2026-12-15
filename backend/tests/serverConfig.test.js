import test from 'node:test';
import assert from 'node:assert/strict';
import {editorialFixture} from './fixtures/editorial.js';

test('legacy history path is never selected by the editorial profile',async t=>{
  const {runtime}=await editorialFixture(t,{market:{historyDir:'data/custom-market',historyPersist:true}});
  assert.equal(runtime.config.market,undefined);
  assert.match(runtime.storageManager.options.databasePath,/fixture\.sqlite$/);
});
test('provider budgets and trading strategies cannot activate financial services',async t=>{
  const {runtime}=await editorialFixture(t,{market:{enabled:true,provider:'twelve',fallbackProvider:'yahoo'},apiLimits:{twelveDailyLimit:100}});
  assert.equal(runtime.app.locals.marketHistoryStore,undefined);
  assert.deepEqual(runtime.config.news.providers,[]);
  assert.equal(runtime.config.news.rssFeeds.length,0);
});
