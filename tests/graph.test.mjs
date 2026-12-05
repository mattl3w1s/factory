import test from 'node:test';
import assert from 'node:assert/strict';
import { contextHint } from '../src/graph.mjs';
test('context hints are optional and deterministic',()=>{
  const graph={nodes:[{path:'src/payment-service.ts'},{path:'src/user.ts'},{path:'tests/payment.test.ts'}]};
  assert.deepEqual(contextHint(graph,'payment service'),['src/payment-service.ts','tests/payment.test.ts']);
});
