import test from 'node:test';
import assert from 'node:assert/strict';
import {compareBuilds,buildWarnings,ADAPTER_BUILD} from '../src/config.js';

test('startup checks detect stale adapters even at equal package versions',()=>{
  const adapter={version:'1',dirty:false,checkoutCommitAtStart:'a',release:{contractHash:'x'}};
  assert.equal(compareBuilds(adapter,adapter).status,'aligned');
  assert.equal(compareBuilds({...adapter,dirty:true},adapter).status,'unknown');
  assert.equal(compareBuilds(undefined,adapter).status,'unknown');
  assert.equal(compareBuilds({...adapter,checkoutCommitAtStart:'b'},adapter).status,'mismatch');
  assert.equal(compareBuilds({...adapter,release:{contractHash:'y'}},adapter).status,'mismatch');
  assert.equal(buildWarnings({...ADAPTER_BUILD,release:{contractHash:'other'}}).length,1);
});
