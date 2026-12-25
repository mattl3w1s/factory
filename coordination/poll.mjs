import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

function eligible(queue, role, worker, host='unspecified') {
  const tasks = queue.tasks;
  const done = new Set(tasks.filter(t=>t.status==='complete').map(t=>t.id));
  const owned = tasks.filter(t=>t.claim?.worker_id===worker && t.claim?.role===role &&
    (role==='I' ? t.status==='claimed' : ['reviewing','promoting'].includes(t.status)));
  if (owned.length>1) throw Error('Multiple active claims; reconcile before running.');
  if (owned.length) {if(owned[0].requires_host && owned[0].requires_host!==host) throw Error('Owned claim requires another execution host; reconcile.');return owned[0];}
  const rank = role==='I' ? ['ready'] : ['review_ready','promotion_ready'];
  return tasks.filter(t=>rank.includes(t.status) && (!t.requires_host||t.requires_host===host) && (t.depends_on??[]).every(d=>done.has(d)))
    .sort((a,b)=>rank.indexOf(a.status)-rank.indexOf(b.status)||a.priority-b.priority||a.id.localeCompare(b.id))[0];
}
function git(...args) {
  // Default spawnSync maxBuffer is 1 MiB; origin/main queue.json is already larger.
  const r=spawnSync('git',args,{encoding:'utf8',maxBuffer:16*1024*1024});
  if(r.error||r.status!==0) throw Error('Git operation failed: '+args[0]);
  return r.stdout.trim();
}
function readQueue() {
  git('fetch','--quiet','origin','main');
  return JSON.parse(git('show','origin/main:coordination/queue.json'));
}
function selfTest() {
  const q={tasks:[{id:'x',priority:1,status:'blocked',depends_on:[]},{id:'a',priority:2,status:'ready',depends_on:['x']},{id:'b',priority:3,status:'ready',depends_on:[]},{id:'r',status:'review_ready',priority:4,depends_on:[]},{id:'p',status:'promotion_ready',priority:1,depends_on:[]}]};
  assert.equal(eligible(q,'I','i').id,'b');
  assert.equal(eligible(q,'R','r').id,'r');
  q.tasks[0].status='complete';
  assert.equal(eligible(q,'I','i').id,'a');
  q.tasks[2].status='claimed';q.tasks[2].claim={role:'I',worker_id:'i'};
  assert.equal(eligible(q,'I','i').id,'b');
  assert.equal(eligible({tasks:[]},'I','i'),undefined);
  q.tasks[2].status='complete';delete q.tasks[2].claim;q.tasks[1].requires_host='owner_laptop';
  assert.equal(eligible(q,'I','i'),undefined);
  assert.equal(eligible(q,'I','i','owner_laptop').id,'a');
  console.log('poll selector self-test: 7 checks passed');
}
async function main() {
  if(process.argv.includes('--self-test')) return selfTest();
  const role=process.argv[2],worker=process.env.FACTORY_WORKER_ID;
  const backend=process.env.FACTORY_WORKER_BACKEND||'pi',host=process.env.FACTORY_EXECUTION_HOST||'unspecified';
  if(!['pi','claude'].includes(backend)) throw Error('FACTORY_WORKER_BACKEND must be pi or claude; no fallback.');
  if(!['I','R'].includes(role)||!worker||!/^[A-Za-z0-9_-]{1,64}$/.test(worker))
    throw Error('Usage: FACTORY_WORKER_ID=unique-id node coordination/poll.mjs I|R [--watch]');
  if(git('status','--porcelain')) throw Error('Use a dedicated clean dispatch checkout.');
  const watch=process.argv.includes('--watch');
  for(;;) {
    const queue=readQueue(), task=eligible(queue,role,worker,host);
    if(!task) {
      if(!watch) return console.log('No eligible work; no inference invoked.');
      await sleep(60000);continue;
    }
    if(git('status','--porcelain')) throw Error('Dispatch checkout is dirty; inspect before restarting.');
    const before=JSON.stringify(task);
    const prompt='You are Factory development worker '+worker+' role '+role+
      '. Read current origin/main versions of AGENTS.md and coordination/README.md, coordination/WORKER.md, queue.json, and applicable docs. Process exactly task '+task.id+
      ' if still eligible, using the atomic claim or existing owned claim. No work if eligibility changed. Follow strict scope, independent verification, usage/provenance and promotion rules. Never put secrets in prompts or logs. Stop when that one task is submitted, reviewed, promoted, or blocked. Use a separate candidate worktree.';
    console.log('Dispatching '+role+' '+task.id+' ('+task.status+')');
    const r=backend==='claude'
      ? spawnSync(process.execPath,[fileURLToPath(new URL('./claude-subscription.mjs',import.meta.url)),'-p','--permission-mode','acceptEdits','--max-turns','25','--',prompt],{stdio:'inherit'})
      : spawnSync('mise',['exec','--','pi','--print',prompt],{stdio:'inherit'});
    if(r.status!==0) throw Error('Selected backend exited unsuccessfully; stopped to avoid burning quota. No fallback.');
    const after=readQueue().tasks.find(t=>t.id===task.id);
    if(!after||JSON.stringify(after)===before||['claimed','reviewing','promoting'].includes(after.status)&&after.claim?.worker_id===worker)
      throw Error('No completed handoff or claim remains owned; stopped to avoid repeated inference. Inspect queue/worktree.');
    if(!watch) return;
    await sleep(60000);
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
