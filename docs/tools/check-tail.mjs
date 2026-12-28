#!/usr/bin/env node
// Measures the failing-check feedback on recorded output. No model calls.
import assert from 'node:assert/strict';
import { selectFeedback } from '../../src/context-check.mjs';

// Recorded with Node 24.11 `node --test --test-reporter=tap`: one early failure, then 40 passes.
// Paths are rewritten to /repo and durations fixed; the repeated pass blocks are rebuilt by a loop.
const failure=`TAP version 13
# Subtest: adds totals
not ok 1 - adds totals
  ---
  duration_ms: 1
  type: 'test'
  location: '/repo/a.test.mjs:3:1'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly equal:
    
    2 !== 3
    
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 3
  actual: 2
  operator: 'strictEqual'
  stack: |-
    TestContext.<anonymous> (file:///repo/a.test.mjs:3:31)
    Test.runInAsyncScope (node:async_hooks:214:14)
    Test.run (node:internal/test_runner/test:1106:25)
    Test.start (node:internal/test_runner/test:1003:17)
    startSubtestAfterBootstrap (node:internal/test_runner/harness:358:17)
  ...`;
const passes=Array.from({length:40},(_,i)=>`# Subtest: passes ${i+1}
ok ${i+2} - passes ${i+1}
  ---
  duration_ms: 1
  type: 'test'
  ...`);
const summary=`1..41
# tests 41
# suites 0
# pass 40
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1`;
// A script that threw, not a test runner.
const plain=`file:///repo/build.mjs:2
throw new Error('missing manifest');
^

Error: missing manifest
    at file:///repo/build.mjs:2:7

Node.js v24.11.0`;

const emitted=(id,text,channel='stdout')=>text.split('\n').map(line=>({id,channel,line}));
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const failed=id=>({id,passed:false});

function selfTest(){
  const tap=emitted('unit',[failure,...passes,summary].join('\n'));
  const before=tap.slice(-12),after=selectFeedback(tap,[failed('unit')]);
  const shown=after.tail.map(e=>e.line).join('\n');
  assert.ok(!before.some(l=>l.line.includes('adds totals')));
  for(const text of ['not ok 1 - adds totals','2 !== 3',"location: '/repo/a.test.mjs:3:1'"])assert.ok(shown.includes(text),text);
  assert.equal(after.omittedFailures,0);
  assert.ok(bytes(after.tail)<=4096);

  const other=emitted('build',plain,'stderr');
  assert.deepEqual(selectFeedback(other,[failed('build')]),{tail:other.slice(-12)});
  assert.deepEqual(selectFeedback(tap,[{id:'unit',passed:true}]),{tail:[]});

  // Many failures stay within the bound, in order, and the rest are counted.
  const many=emitted('unit',Array.from({length:30},(_,i)=>failure.replaceAll('not ok 1 - adds totals',`not ok ${i+1} - case ${i+1}`)).join('\n'));
  const bounded=selectFeedback(many,[failed('unit')]);
  assert.ok(bytes(bounded.tail)<=4096);
  assert.ok(bounded.tail[0].line.startsWith('not ok 1 - case 1\n'));
  assert.equal(bounded.tail.length+bounded.omittedFailures,30);

  // Parents and TODO are skipped, and another failing check stays visible.
  const nested=emitted('unit',`    not ok 1 - inner
      ---
      failureType: 'testCodeFailure'
      ...
not ok 1 - outer
  ---
  failureType: 'subtestsFailed'
  ...
not ok 2 - later # TODO`);
  const mixed=selectFeedback([...nested,...other],[failed('unit'),failed('build')]);
  assert.deepEqual(mixed.tail.map(e=>e.id),['build','unit']);
  assert.ok(mixed.tail[0].line.includes('missing manifest'));
  assert.ok(mixed.tail[1].line.startsWith('not ok 1 - inner'));

  return {recordedLines:tap.length,lastLinesBytes:bytes(before),lastLinesNamedFailure:false,selectedBytes:bytes(after.tail),selectedNamedFailure:true};
}

if(process.argv[2]!=='--self-test'){console.error('usage: node docs/tools/check-tail.mjs --self-test');process.exit(1);}
console.log(JSON.stringify(selfTest()));
