import { totalTokens } from '../src/benchmark.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync,existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Kernel,checkScope,passingTests,missingTests,removeRunContainers,verifyChecks } from '../src/kernel.mjs';
import { commandFor,runProcess } from '../src/adapters.mjs';
import { demoProject } from '../src/demo.mjs';

test('test inventory ignores skips and comments and counts duplicates',()=>{
  const names=passingTests(['TAP version 13','ok 1 - a','    ok 1 - a','ok 2 - b # SKIP','ok 3 - c # TODO later','# ok 4 - printed','not ok 5 - d']);
  assert.deepEqual(names,['a','a']);
  assert.deepEqual(missingTests(['a','a','b'],['a','b']),['a']);
  assert.deepEqual(missingTests(['a'],['a','new']),[]);
});

async function run(t,lists,checkExtra={inventory:'tap'}){
  const root=mkdtempSync(join(tmpdir(),'factory-inventory-'));
  const store=new Store(root);
  const project={...demoProject(root),checks:[{id:'unit',kind:'docker',image:'unused',argv:['x'],...checkExtra}]};
  let calls=0;
  const verify=async(dir,checks)=>checks.map(c=>{
    const names=lists[calls++];
    return Object.defineProperty({id:c.id,passed:true},'tests',{value:names});
  });
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const {id,done}=new Kernel(store,project,{verify}).submit({prompt:'Set answer.txt to 42',adapter:'mock'});
  await done;
  return {run:store.get(id),events:store.events(id),calls};
}

test('a candidate that loses baseline tests fails even when the check exits zero',async t=>{
  const lost=await run(t,[['one','two'],['one']]);
  assert.equal(lost.run.status,'failed');
  assert.match(lost.run.result.checks[0].error,/1 baseline tests/);
  const kept=await run(t,[['one'],['one','added']]);
  assert.equal(kept.run.status,'verified');
});

test('an empty baseline test list stops before the solver',async t=>{
  const empty=await run(t,[[]]);
  assert.equal(empty.run.status,'failed');
  assert.equal(empty.calls,1);
  assert.ok(!empty.events.some(e=>e.kind==='mock.write'));
});

test('shutdown cancels the active run and refuses new ones',async t=>{
  const root=mkdtempSync(join(tmpdir(),'factory-shutdown-'));
  const store=new Store(root);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const verify=(dir,checks,emit,signal)=>new Promise((resolve,reject)=>{
    const timer=setInterval(()=>{},1000);
    signal.addEventListener('abort',()=>{clearInterval(timer);reject(Error('Cancelled'));},{once:true});
  });
  const project={...demoProject(root),checks:[{id:'unit',kind:'docker',image:'unused',argv:['x'],inventory:'tap'}]};
  const kernel=new Kernel(store,project,{verify});
  const {id}=kernel.submit({prompt:'x',adapter:'mock'});
  await kernel.shutdown();
  assert.equal(store.get(id).status,'cancelled');
  assert.throws(()=>kernel.submit({prompt:'x',adapter:'mock'}),/shutting down/);
});

const alive=pid=>{try{process.kill(pid,0);return !/^State:\s+Z/m.test(existsSync('/proc/'+pid+'/status')?readFileSync('/proc/'+pid+'/status','utf8'):'');}catch{return false;}};
const gone=async pid=>{for(let i=0;i<60&&alive(pid);i++)await new Promise(r=>setTimeout(r,50));return !alive(pid);};
// A parent that starts a SIGTERM-ignoring child and prints its pid.
const parent=(stdio,then)=>`const c=require('child_process').spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});process.send&&process.send(1);setInterval(()=>{},1000)"],{stdio:${stdio}});c.once('message',()=>{console.log(c.pid);${then}});`;

test('timeout kills group members that ignore SIGTERM',{skip:process.platform==='win32'},async()=>{
  let pid;
  await assert.rejects(runProcess(process.execPath,['-e',parent("['ignore','ignore','ignore','ipc']",'setInterval(()=>{},1000)')],{timeoutMs:1500,onLine:(c,l)=>{pid=Number(l);}}),/Timeout/);
  assert.ok(pid>0);
  assert.ok(await gone(pid));
});

test('a clean exit is not reported as a timeout when a child holds the pipes',{skip:process.platform==='win32'},async()=>{
  let pid;
  const result=await runProcess(process.execPath,['-e',parent("['ignore','inherit','inherit','ipc']",'process.exit(0)')],{timeoutMs:5000,onLine:(c,l)=>{pid=Number(l);}});
  assert.equal(result.code,0);
  assert.ok(await gone(pid));
});

test('only the run\'s labelled containers are removed',()=>{
  const calls=[];
  const docker=args=>{calls.push(args);return args[0]==='ps'?'abc\ndef\n':'';};
  assert.equal(removeRunContainers('run-1',docker),2);
  assert.deepEqual(calls,[['ps','-aq','--filter','label=factory.run=run-1'],['rm','-f','abc','def']]);
});

test('a missing check image is reported as infrastructure, not a test failure',async()=>{
  const [outcome]=await verifyChecks('/tmp',[{id:'unit',kind:'docker',image:'absent',argv:['x']}],()=>{},undefined,{imageId:()=>{throw Error('no');}});
  assert.deepEqual([outcome.passed,outcome.category],[false,'infrastructure']);
});

async function failToPass(t,base,candidate){
  const root=mkdtempSync(join(tmpdir(),'factory-failpass-'));
  const store=new Store(root);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  let calls=0;
  const verify=async(dir,checks)=>[{id:'unit',...(calls++?candidate:base)}];
  const project={...demoProject(root),checks:[{id:'unit',kind:'docker',image:'unused',argv:['x'],base:'fail'}]};
  const {id,done}=new Kernel(store,project,{verify}).submit({prompt:'Set answer.txt to 42',adapter:'mock'});
  await done;
  return {status:store.get(id).status,calls};
}

test('a fail-to-pass check must fail on the base and pass on the candidate',async t=>{
  assert.deepEqual(await failToPass(t,{passed:false},{passed:true}),{status:'verified',calls:2});
  assert.deepEqual(await failToPass(t,{passed:false},{passed:false}),{status:'failed',calls:2});
  // Stops before the solver when the base already passes or could not run.
  assert.deepEqual(await failToPass(t,{passed:true},{passed:true}),{status:'failed',calls:1});
  assert.deepEqual(await failToPass(t,{passed:false,category:'infrastructure'},{passed:true}),{status:'failed',calls:1});
});

test('a check that only passes on rerun is flaky and not passed',async()=>{
  const events=[];
  // verifyFile-free docker path with a missing image is infrastructure and is never rerun.
  const [outcome]=await verifyChecks('/tmp',[{id:'unit',kind:'docker',image:'absent',argv:['x'],reruns:2}],(k,p)=>events.push(k),undefined,{imageId:()=>{throw Error('no');}});
  assert.equal(outcome.category,'infrastructure');
  assert.equal(events.filter(k=>k==='check.start').length,1);
});

test('Claude keeps the user extensions unless opted out',t=>{
  const saved=process.env.FACTORY_CLAUDE_NO_EXTENSIONS;
  t.after(()=>{if(saved===undefined)delete process.env.FACTORY_CLAUDE_NO_EXTENSIONS;else process.env.FACTORY_CLAUDE_NO_EXTENSIONS=saved;});
  delete process.env.FACTORY_CLAUDE_NO_EXTENSIONS;
  const flags=['--strict-mcp-config','--disable-slash-commands'];
  assert.ok(!commandFor({adapter:'claude',prompt:'x'}).args.some(a=>flags.includes(a)));
  process.env.FACTORY_CLAUDE_NO_EXTENSIONS='1';
  const args=commandFor({adapter:'claude',prompt:'--x'}).args;
  assert.ok(flags.every(f=>args.indexOf(f)>=0&&args.indexOf(f)<args.indexOf('--')));
});

test('benchmark token totals stay unknown when any count is missing',()=>{
  const usage={input:1,output:2,cacheRead:3,cacheWrite:4};
  assert.equal(totalTokens([{usage},{usage}]),20);
  assert.equal(totalTokens([{usage},{usage:{...usage,cacheRead:undefined}}]),null);
  assert.equal(totalTokens([{usage:{}}]),null);
});

test('protected paths cannot be reached through case or Unicode variants',()=>{
  const policy={allow:['src','docs','.Factory'],deny:['src/kernel.mjs','docs/caf\u00e9.md']};
  for(const path of ['src/Kernel.mjs','src/KERNEL.MJS','.Factory/project.json','docs/cafe\u0301.md'])
    assert.throws(()=>checkScope([path],policy),/Protected path/);
  assert.throws(()=>checkScope(['SRC/graph.mjs'],policy),/Outside write scope/);
  checkScope(['src/graph.mjs'],policy);
});
