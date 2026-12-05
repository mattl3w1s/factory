import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Kernel,checkScope,validateSpec } from '../src/kernel.mjs';
import { demoProject } from '../src/demo.mjs';
import { commandFor,mergeUsage,usageFrom,nativeEnv,runProcess } from '../src/adapters.mjs';
import { benchmark } from '../src/benchmark.mjs';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'factory-test-'));
  const store=new Store(root);
  const project=demoProject(root);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  return {store,project,kernel:new Kernel(store,project)};
}
test('demo solves in a separate checkout and independently verifies',async t=>{
  const {store,project,kernel}=fixture(t);
  const {id,done}=kernel.submit({adapter:'mock',prompt:'Set answer.txt to 42',context:'graph'});
  await done;
  const run=store.get(id);
  assert.equal(run.status,'verified');
  assert.equal(readFileSync(join(project.repo,'answer.txt'),'utf8'),'0\n');
  assert.match(readFileSync(run.result.patch,'utf8'),/\+42/);
  assert.equal(store.events(id).filter(e=>e.kind==='check.result').length,1);
  assert.deepEqual(run.usage,{});
});
test('failure cannot be declared successful by solver',async t=>{
  const {store,project,kernel}=fixture(t);project.checks[0].equals='43\n';
  const {id,done}=kernel.submit({adapter:'mock',prompt:'Set answer.txt'});await done;
  assert.equal(store.get(id).status,'failed');
});
test('no checks cannot produce verified status',async t=>{
  const {store,project,kernel}=fixture(t);project.checks=[];
  const {id,done}=kernel.submit({adapter:'mock',prompt:'Set answer.txt'});await done;
  assert.equal(store.get(id).status,'unverified');
});
test('scope enforcement rejects traversal and protected changes',()=>{
  for(const p of ['../a','.git/config','.factory/project.json','src/../../x','/tmp/x','tests/x'])assert.throws(()=>checkScope([p],{allow:['src'],deny:['tests']}));
  assert.doesNotThrow(()=>checkScope(['src/a.mjs'],{allow:['src']}));
  assert.throws(()=>checkScope(['src-other/a.mjs'],{allow:['src']}));
});
test('native invocation uses argument vectors, no bypass flags',()=>{
  for(const adapter of ['pi','claude','cursor']){
    const {args}=commandFor({adapter,model:'valid-model',prompt:'--dangerously-skip-permissions'});
    assert.equal(args.at(-1),'--dangerously-skip-permissions');
    assert.equal(args.at(-2),'--');
    assert.ok(!args.slice(0,-1).includes('--dangerously-skip-permissions'));
    assert.ok(!args.includes('--force'));
  }
  assert.throws(()=>commandFor({adapter:'pi',model:'--bad',prompt:'x'}));
});
test('usage accounting preserves unknown and avoids duplicate cumulative costs',()=>{
  const u=usageFrom('claude',{type:'result',usage:{input_tokens:20},total_cost_usd:0.01});
  assert.deepEqual(mergeUsage(mergeUsage({},u),u),{input:20,usd:0.01});
  assert.equal(usageFrom('cursor',{type:'result'}),null);
  const delta=usageFrom('pi',{type:'message_end',message:{role:'assistant',usage:{input:5,output:2,cost:{total:0.001}}}});
  assert.equal(mergeUsage(mergeUsage({},delta),delta).input,10);
});
test('time bound terminates child process',async()=>{
  await assert.rejects(runProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{timeoutMs:30}),/Timeout/);
});
test('benchmark preserves base and pairs variants',async t=>{
  const {kernel,project}=fixture(t);
  const r=await benchmark(kernel,{tasks:[{id:'a',prompt:'answer'}],variants:[{id:'a',adapter:'mock'},{id:'b',adapter:'mock',context:'graph'}],repeats:2});
  assert.equal(r.trials.length,4);assert.ok(r.trials.every(x=>x.base===project.base));
  assert.ok(r.summary.every(s=>s.verified===2&&s.reportedUsd===null));
});

test('tools profile executes the context primitive in the mock run',async t=>{
  const {store,kernel}=fixture(t);
  const {id,done}=kernel.submit({adapter:'mock',prompt:'Set answer.txt to 42',context:'tools'});await done;
  assert.equal(store.get(id).status,'verified');
  const events=store.events(id);
  assert.ok(events.some(e=>e.kind==='context.tool'&&e.payload.action==='read'));
  assert.ok(events.some(e=>e.kind==='prompt.submitted'&&e.payload.bytes>0));
});

test('Pi discovers configured providers by default and supports explicit isolated extensions',()=>{
  const keys=['FACTORY_PI_NO_EXTENSIONS','FACTORY_PI_EXTENSIONS'];
  const old=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  try{
    for(const k of keys)delete process.env[k];
    const plain=commandFor({adapter:'pi',model:'cursor/auto',prompt:'x'}).args;
    assert.ok(!plain.includes('--no-extensions'));
    assert.ok(plain.includes('cursor/auto'));
    process.env.FACTORY_PI_NO_EXTENSIONS='1';
    process.env.FACTORY_PI_EXTENSIONS=JSON.stringify(['/tmp/provider.ts']);
    const args=commandFor({adapter:'pi',prompt:'x',contextSession:'/tmp/context.json'}).args;
    assert.ok(args.includes('--no-extensions'));
    assert.ok(args.includes('/tmp/provider.ts'));
    assert.ok(args.some(x=>x.endsWith('/extensions/context.ts')));
  }finally{for(const k of keys){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}}
});
test('Pi placeholder zero usage is not a measured zero',()=>{
  assert.equal(usageFrom('pi',{type:'message_end',message:{role:'assistant',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,cost:{total:0}}}}),null);
});
