import test from 'node:test';
import assert from 'node:assert/strict';
import { contextHint, focusPlan } from '../src/graph.mjs';
test('context hints are optional and deterministic',()=>{
  const graph={nodes:[{path:'src/payment-service.ts'},{path:'src/user.ts'},{path:'tests/payment.test.ts'}]};
  assert.deepEqual(contextHint(graph,'payment service'),['src/payment-service.ts','tests/payment.test.ts']);
});

test('focused context is bounded, deterministic and expandable',()=>{
  const graph={nodes:['src/payment.ts','src/db.ts','tests/payment.test.ts','src/unrelated.ts'].map(path=>({path})),edges:[{from:'src/payment.ts',to:'src/db.ts'},{from:'tests/payment.test.ts',to:'src/payment.ts'}]};
  const plan=focusPlan(graph,'Fix src/payment.ts',{maxFiles:2,maxSeeds:1});
  assert.deepEqual(plan.files,[{path:'src/payment.ts',reason:'task-match'},{path:'src/db.ts',reason:'direct-neighbor',of:'src/payment.ts'}]);
  assert.deepEqual(focusPlan(graph,'Fix src/payment.ts',{maxFiles:2,maxSeeds:1}),plan);
  assert.equal(plan.indexedFiles,4);
  assert.equal(plan.expandable,true);
  assert.deepEqual(focusPlan(graph,'xyzabc').files,[]);
});
