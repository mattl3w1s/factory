import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brief, claim, discard, outline, prepare, reviewCard, reviewDiff } from './work.mjs';
import { afterStop, promote } from './promote.mjs';
import { coordinate } from './coordinate.mjs';
import { archivePath, restore } from '../docs/tools/queue-archive.mjs';

const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const INVALID_OWNED_CLAIM = 'Owned claim has invalid timestamps or base pin; reconcile.';
const UTC_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SAFE_SHA = /^[0-9a-f]{40}$/;

function validUtc(value) {
  if (typeof value !== 'string') return false;
  const match = UTC_TS.exec(value);
  if (!match) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  const parsed = new Date(ms);
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() + 1 === month
    && parsed.getUTCDate() === day
    && parsed.getUTCHours() === hour
    && parsed.getUTCMinutes() === minute
    && parsed.getUTCSeconds() === second;
}
function ownedClaimValid(claim) {
  return Boolean(claim) && validUtc(claim.claimed_at) && validUtc(claim.heartbeat_at) && typeof claim.base_sha === 'string' && SAFE_SHA.test(claim.base_sha);
}
// Code waiting to be merged. Starting another code task now would move main under
// its review and force a model to do the merge.
const IN_FLIGHT=['submitted','review_ready','reviewing','reviewed','promotion_ready','promoting'];
function eligible(queue, role, worker, host='unspecified', parallel=false) {
  const tasks = queue.tasks;
  const done = new Set(tasks.filter(t=>t.status==='complete').map(t=>t.id));
  const owned = tasks.filter(t=>t.claim?.worker_id===worker && t.claim?.role===role &&
    (role==='I' ? t.status==='claimed' : ['reviewing','promoting'].includes(t.status)));
  if (owned.length>1) throw Error('Multiple active claims; reconcile before running.');
  if (owned.length) {
    if (!ownedClaimValid(owned[0].claim)) throw Error(INVALID_OWNED_CLAIM);
    if(owned[0].requires_host && owned[0].requires_host!==host) throw Error('Owned claim requires another execution host; reconcile.');
    return owned[0];
  }
  const rank = role==='I' ? ['ready'] : ['review_ready','promotion_ready'];
  const wait=role==='I' && !parallel && tasks.some(t=>t.kind==='code' && IN_FLIGHT.includes(t.status));
  return tasks.filter(t=>rank.includes(t.status) && !(wait && t.kind==='code') && (!t.requires_host||t.requires_host===host) && (t.depends_on??[]).every(d=>done.has(d)))
    .sort((a,b)=>rank.indexOf(a.status)-rank.indexOf(b.status)||a.priority-b.priority||a.id.localeCompare(b.id))[0];
}
function git(...args) {
  // Default spawnSync maxBuffer is 1 MiB; origin/main queue.json is already larger.
  const r=spawnSync('git',args,{stdio:['ignore','pipe','pipe'],timeout:120000,encoding:'utf8',maxBuffer:GIT_MAX_BUFFER});
  if(r.error||r.status!==0) throw Error('Git operation failed: '+args[0]);
  return r.stdout.trim();
}
function readQueue() {
  git('fetch','--quiet','origin','main');
  return JSON.parse(git('show','origin/main:coordination/queue.json'));
}
const LEAN=['--strict-mcp-config','--disable-slash-commands','--tools','Bash,Read,Edit,Write,Glob,Grep,TaskStop'];
// Owner-authorized exception for unattended Claude work on the actual owner laptop.
function claudeDispatchArgs(host, prompt) {
  const permissions = host === 'owner_laptop'
    ? ['--dangerously-skip-permissions']
    : ['--permission-mode','acceptEdits'];
  // Workers need shell and file tools only. Leaving out the owner's connectors
  // and skills keeps mail and documents out of reach of an unattended session
  // and cuts the context carried on every turn.
  return [fileURLToPath(new URL('./claude-subscription.mjs',import.meta.url)),
    '-p',...permissions,...LEAN,'--max-turns','25','--',prompt];
}
// Characters of a successful command's output a Claude worker keeps in context.
const TOOL_OUTPUT_CAP='12000';
// An operator's own BASH_MAX_OUTPUT_LENGTH wins; FACTORY_TOOL_OUTPUT_CAP=0 is the control.
function claudeEnv(env) {
  if(env.FACTORY_TOOL_OUTPUT_CAP==='0'||env.BASH_MAX_OUTPUT_LENGTH!==undefined) return env;
  return {...env,BASH_MAX_OUTPUT_LENGTH:TOOL_OUTPUT_CAP};
}
// Tidying after a merge. A failure is logged and never undoes or fails the promotion.
async function tidy(id) {
  try {
    const { cleanup } = await import('../docs/tools/branch-cleanup.mjs');
    const queue = readQueue();
    // The coordinator may already have archived this task; cleanup needs its full record.
    queue.tasks = queue.tasks.map(t => t.id === id && t.archived ? restore(t, git('show', 'origin/main:' + archivePath(id)) + '\n') : t);
    const r = cleanup(process.cwd(), queue, { apply: true, only: id });
    console.log('Cleanup '+id+': '+r.branches.delete.length+' branches, '+r.worktrees.remove.length+' worktrees removed; kept '+
      JSON.stringify([...Object.keys(r.branches.kept),...Object.keys(r.worktrees.kept)]));
  } catch(e) { console.error('Cleanup failed for '+id+': '+e.message); }
}
function selfTest() {
  const sha='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const ts='2026-12-25T00:00:00Z';
  const validClaim={role:'I',worker_id:'i',claimed_at:ts,heartbeat_at:ts,base_sha:sha};
  const q={tasks:[{id:'x',priority:1,status:'blocked',depends_on:[]},{id:'a',priority:2,status:'ready',depends_on:['x']},{id:'b',priority:3,status:'ready',depends_on:[]},{id:'r',status:'review_ready',priority:4,depends_on:[]},{id:'p',status:'promotion_ready',priority:1,depends_on:[]}]};
  assert.equal(eligible(q,'I','i').id,'b');
  assert.equal(eligible(q,'R','r').id,'r');
  q.tasks[0].status='complete';
  assert.equal(eligible(q,'I','i').id,'a');
  q.tasks[2].status='claimed';q.tasks[2].claim={...validClaim};
  assert.equal(eligible(q,'I','i').id,'b');
  assert.equal(eligible({tasks:[]},'I','i'),undefined);
  q.tasks[2].status='complete';delete q.tasks[2].claim;q.tasks[1].requires_host='owner_laptop';
  assert.equal(eligible(q,'I','i'),undefined);
  assert.equal(eligible(q,'I','i','owner_laptop').id,'a');

  const ownedInvalid = claim => {
    const queue={tasks:[{id:'b',priority:3,status:'claimed',depends_on:[],claim},{id:'c',priority:1,status:'ready',depends_on:[]}]};
    assert.throws(() => eligible(queue,'I','i'), err => err.message === INVALID_OWNED_CLAIM);
  };
  ownedInvalid({role:'I',worker_id:'i',heartbeat_at:ts,base_sha:sha});
  ownedInvalid({role:'I',worker_id:'i',claimed_at:ts,base_sha:sha});
  ownedInvalid({role:'I',worker_id:'i',claimed_at:ts,heartbeat_at:ts});
  ownedInvalid({role:'I',worker_id:'i',claimed_at:'yesterday',heartbeat_at:ts,base_sha:sha});
  ownedInvalid({role:'I',worker_id:'i',claimed_at:ts,heartbeat_at:'2026-12-25T00:00:00+00:00',base_sha:sha});
  ownedInvalid({role:'I',worker_id:'i',claimed_at:ts,heartbeat_at:ts,base_sha:'not-a-sha'});
  ownedInvalid({role:'I',worker_id:'i',claimed_at:'2026-02-30T00:00:00Z',heartbeat_at:ts,base_sha:sha});
  ownedInvalid({role:'I',worker_id:'i',claimed_at:ts,heartbeat_at:'2026-12-25T24:00:00Z',base_sha:sha});
  assert.equal(validUtc('2026-12-25T00:00:00.123Z'), true);
  assert.equal(validUtc('2024-02-29T00:00:00Z'), true);
  const validOwned={tasks:[{id:'b',priority:3,status:'claimed',depends_on:[],claim:{...validClaim}},{id:'c',priority:1,status:'ready',depends_on:[]}]};
  assert.equal(eligible(validOwned,'I','i').id,'b');
  const hostOwned={tasks:[{id:'b',priority:3,status:'claimed',depends_on:[],requires_host:'owner_laptop',claim:{...validClaim}}]};
  assert.throws(() => eligible(hostOwned,'I','i'), /another execution host/);
  assert.equal(eligible(hostOwned,'I','i','owner_laptop').id,'b');

  const busy={tasks:[{id:'a',kind:'code',priority:1,status:'ready'},{id:'b',kind:'report',priority:2,status:'ready'},{id:'c',kind:'code',priority:3,status:'review_ready'}]};
  assert.equal(eligible(busy,'I','i').id,'b');
  assert.equal(eligible(busy,'I','i','unspecified',true).id,'a');
  busy.tasks[2].status='promoted';
  assert.equal(eligible(busy,'I','i').id,'a');

  assert.ok(GIT_MAX_BUFFER > 1024 * 1024);
  const dir=mkdtempSync(join(tmpdir(),'factory-poll-large-'));
  try {
    const payload='{"tasks":[],"pad":"'+'x'.repeat(1024 * 1024 + 64)+'"}';
    writeFileSync(join(dir,'queue.json'), payload);
    const run=(args, cwd=dir) => {
      const r=spawnSync('git',args,{cwd,encoding:'utf8',maxBuffer:GIT_MAX_BUFFER});
      if(r.error||r.status!==0) throw Error('Git operation failed: '+args[0]);
      return r.stdout.trim();
    };
    run(['init','-b','main']);
    run(['config','user.email','fixture@example.invalid']);
    run(['config','user.name','fixture']);
    run(['add','queue.json']);
    run(['commit','-m','large-queue']);
    const shown=run(['show','HEAD:queue.json']);
    assert.ok(shown.length > 1024 * 1024);
    assert.deepEqual(JSON.parse(shown).tasks, []);
    const tiny=spawnSync('git',['show','HEAD:queue.json'],{cwd:dir,encoding:'utf8',maxBuffer:1024*1024});
    assert.ok(tiny.error);
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }

  const localArgs=claudeDispatchArgs('owner_laptop','fixture prompt');
  assert.deepEqual(localArgs.slice(1), ['-p','--dangerously-skip-permissions',...LEAN,'--max-turns','25','--','fixture prompt']);
  assert.deepEqual(claudeDispatchArgs('unspecified','fixture prompt').slice(1),
    ['-p','--permission-mode','acceptEdits',...LEAN,'--max-turns','25','--','fixture prompt']);
  assert.deepEqual(claudeEnv({A:'1'}),{A:'1',BASH_MAX_OUTPUT_LENGTH:'12000'});
  assert.deepEqual(claudeEnv({BASH_MAX_OUTPUT_LENGTH:'20000'}),{BASH_MAX_OUTPUT_LENGTH:'20000'});
  assert.deepEqual(claudeEnv({FACTORY_TOOL_OUTPUT_CAP:'0'}),{FACTORY_TOOL_OUTPUT_CAP:'0'});
  console.log('poll selector self-test: 30 checks passed');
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
    // Routine transitions need no model. A failure never stops the worker.
    try{coordinate(process.cwd(),{worker});}
    catch(e){console.error('Coordinator failed: '+e.message);}
    let queue;
    try{queue=readQueue();}
    catch(e){if(!watch)throw e;console.error(e.message);await sleep(60000);continue;}
    const task=eligible(queue,role,worker,host,process.env.FACTORY_PARALLEL==='1');
    if(!task) {
      if(!watch) return console.log('No eligible work; no inference invoked.');
      await sleep(60000);continue;
    }
    if(git('status','--porcelain')) throw Error('Dispatch checkout is dirty; inspect before restarting.');
    // Claim without inference, then hand the worker a brief and a one-page card.
    const env={...process.env,FACTORY_WORKER_ROLE:role,ENABLE_CLAUDEAI_MCP_SERVERS:'false'};
    let held=task;
    if(task.claim?.worker_id!==worker){
      // A lost race or rejected push costs no inference; try again later.
      try{held=claim(process.cwd(),task.id,{worker,role});}
      catch(e){if(!watch)throw e;console.error(e.message);await sleep(60000);continue;}
    }
    if(held.status==='promoting'){
      let result;
      try{result=await promote(process.cwd(),held,{worker,role});}
      catch(e){result={done:false,reason:e.message};}
      if(result.done){
        console.log('Promoted '+held.id+' as '+result.sha+' without inference');
        await tidy(held.id);
        if(!watch) return;
        await sleep(60000);continue;
      }
      // A push may have landed even if recording failed; the model checks main first.
      const next=afterStop(process.cwd(),held.id,{worker,role},result);
      if(next==='blocked'){
        console.log('Blocked '+held.id+' ('+result.reason+'); nothing merged, no worker dispatched.');
        continue;
      }
      if(next==='wait'){
        console.error('Left '+held.id+' unmerged ('+result.reason+'); no worker dispatched.');
        if(!watch){process.exitCode=1;return;}
        await sleep(60000);continue;
      }
      console.log('Deterministic promotion stopped ('+result.reason+'); dispatching a worker.');
    }
    const before=JSON.stringify(held);
    let card=git('show','origin/main:coordination/ROLE-'+role+'.md');
    if(role==='R') card=reviewCard(card);
    const args={prompt:'You are Factory development worker '+worker+', role '+role+'. You already hold the claim on '+task.id+
      ' (status '+held.status+'); do not claim it again. Process exactly task '+task.id+'.\n\n'+card+'\n\nTask brief:\n'+JSON.stringify(brief(held),null,1)+
      outline(held.attempts?.at(-1)?.candidate?.changed_paths??held.allowed_paths??[],
        path=>git('ls-tree','-r','--name-only','origin/main','--',path).split('\n').filter(Boolean),
        file=>git('show','origin/main:'+file))};
    console.log('Dispatching '+role+' '+task.id+' ('+task.status+')');
    let ready=null;
    try{ready=prepare(process.cwd(),held);}catch(e){console.error('No prepared worktree: '+e.message);}
    // After prepare, which fetches the candidate branch.
    args.prompt+=reviewDiff(held,range=>git('diff','--no-color','--no-ext-diff','--no-textconv',range));
    if(ready) args.prompt+='\n\nA detached worktree at '+ready.sha+' is ready in '+ready.dir+' ; use it.';
    const r=backend==='claude'
      ? spawnSync(process.execPath,claudeDispatchArgs(host,args.prompt),{stdio:'inherit',env:claudeEnv(env)})
      : spawnSync('mise',['exec','--','pi','--print',args.prompt],{stdio:'inherit',env});
    if(r.status!==0) throw Error('Selected backend exited unsuccessfully; stopped to avoid burning quota. No fallback.');
    const after=readQueue().tasks.find(t=>t.id===task.id);
    if(!after||JSON.stringify(after)===before||['claimed','reviewing','promoting'].includes(after.status)&&after.claim?.worker_id===worker)
      throw Error('No completed handoff or claim remains owned; stopped to avoid repeated inference. Inspect queue/worktree.');
    if(ready) discard(process.cwd(),ready.dir);
    if(role==='R' && ['promoted','complete'].includes(after.status)) await tidy(task.id);
    if(!watch) return;
    await sleep(60000);
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
