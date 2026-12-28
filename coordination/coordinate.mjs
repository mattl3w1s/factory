#!/usr/bin/env node
// Routine coordinator transitions with no model: submitted -> review_ready,
// reviewed -> promotion_ready (code) or complete (report), promoted -> complete,
// then archive completed tasks. Anything unusual is left untouched and logged
// once. Releasing blocked tasks, retries, refills and priorities stay with a
// model or the owner.
//
//   FACTORY_WORKER_ID=id node coordination/coordinate.mjs
//   node coordination/coordinate.mjs --self-test
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { archive } from '../docs/tools/queue-archive.mjs';
import { checkScope } from '../src/kernel.mjs';
import { update } from './work.mjs';

const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]s$/i;
const PENDING = ['submitted', 'reviewed', 'promoted'];
const logged = new Set();
const MOVED = Error('already moved');

function git(cwd, args, allowFail) {
  const r = spawnSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    if (allowFail) return null;
    throw Error('git ' + args[0] + ' failed');
  }
  return r.stdout;
}
const ancestor = (cwd, older, newer) => git(cwd, ['merge-base', '--is-ancestor', older, newer], true) !== null;
const recorded = commands => Array.isArray(commands) && commands.length > 0 && commands.every(c => c?.command && c.observed !== undefined);
const complete = record => Boolean(record?.worker_id && (record.provenance || record.agent_provenance) && recorded(record.commands));

// The review records docs/tools/base-oracle.mjs as a command whose observed value
// is the JSON line the tool printed. Every run of this exact pair must have passed.
function oracleRecorded(review, { base_sha: base, head_sha: sha }) {
  if (review.candidate.base_sha !== base) return false;
  const runs = review.commands.flatMap(({ command, observed }) => {
    if (!String(command).includes('docs/tools/base-oracle.mjs')) return [];
    try {
      const result = JSON.parse(observed);
      return result?.base === base && result.head === sha ? [result] : [];
    } catch { return []; }
  });
  return runs.length > 0 && runs.every(r => r.passed === true && Array.isArray(r.failures) && !r.failures.length);
}

// Why the candidate's real diff is not acceptable, or null. With a review, a
// protected change also needs that review's base-oracle run.
function diffProblem(cwd, task, candidate, head, review) {
  const { branch, base_sha: base, head_sha: sha } = candidate ?? {};
  if (!BRANCH.test(branch ?? '') || !SHA.test(base ?? '') || !SHA.test(sha ?? '')) return 'missing candidate fields';
  if (!Array.isArray(task.allowed_paths) || !task.allowed_paths.length) return 'missing allowed_paths';
  const ref = 'refs/heads/' + branch;
  const remote = git(cwd, ['ls-remote', 'origin', ref]).split('\n').map(l => l.split('\t')).find(l => l[1] === ref);
  if (!remote) return 'candidate branch is missing';
  if (remote[0] !== sha) return 'candidate branch moved';
  git(cwd, ['fetch', '--quiet', 'origin', ref]);
  if (!ancestor(cwd, base, head) || !ancestor(cwd, base, sha)) return 'base_sha is not an ancestor of both main and the candidate';
  const fields = git(cwd, ['diff', '--name-status', '--no-renames', '-z', base, sha]).split('\0');
  const policyText = git(cwd, ['show', head + ':.factory/project.json'], true);
  if (policyText === null) return 'project policy is missing on main';
  const policy = JSON.parse(policyText).policy;
  if (!policy) return 'project policy is missing on main';
  if (fields.length < 2) return 'candidate changes nothing';
  let guarded = false;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i], path = fields[i + 1];
    const named = task.allowed_paths.includes(path);
    if (!named && !task.allowed_paths.some(a => a.endsWith('/') && path.startsWith(a))) return 'path outside the task: ' + path;
    if (status !== 'A' && TEST_FILE.test(path)) return 'existing test edited, deleted or renamed: ' + path;
    try { checkScope([path], policy); } catch {
      if (!named) return 'protected path not named file by file: ' + path;
      guarded = true;
    }
  }
  if (guarded && review && !oracleRecorded(review, candidate))
    return 'protected change: approval records no passing base-oracle run for base ' + base + ' head ' + sha;
  return null;
}

// The one transition this task is due, as {next, why}, or {reason} to leave it.
export function decide(cwd, task, head) {
  if (task.claim) return { reason: 'task still has a claim' };
  if (task.status === 'promoted') {
    const sha = task.promotion?.integrated_sha;
    if (!SHA.test(sha ?? '')) return { reason: 'missing integrated_sha' };
    if (!ancestor(cwd, sha, head)) return { reason: 'integrated_sha is not on origin/main' };
    return { next: 'complete', why: 'integrated_sha ' + sha + ' is on origin/main' };
  }
  if (!['code', 'report'].includes(task.kind)) return { reason: 'unknown task kind' };
  const attempt = task.attempts?.at(-1);
  if (!complete(attempt)) return { reason: 'missing submission fields' };
  if (task.status === 'reviewed') {
    const review = task.reviews?.at(-1);
    if (review?.verdict !== 'approve') return { reason: 'latest review verdict is ' + (review?.verdict ?? 'missing') };
    if (!complete(review)) return { reason: 'missing review fields' };
    if (review.candidate?.head_sha !== attempt.candidate?.head_sha) return { reason: 'approval is not for the latest head_sha' };
    if (review.worker_id === attempt.worker_id) return { reason: 'review is not independent' };
  } else if (task.status !== 'submitted') return { reason: 'no automatic transition from ' + task.status };
  const next = task.status === 'submitted' ? 'review_ready' : task.kind === 'report' ? 'complete' : 'promotion_ready';
  const problem = diffProblem(cwd, task, attempt.candidate, head, next === 'promotion_ready' ? task.reviews.at(-1) : null);
  if (problem) return { reason: problem };
  return { next, why: 'checks passed for head ' + attempt.candidate.head_sha };
}

// Completed tasks become stubs, in one non-force commit with their archive files.
function archiveCompleted(cwd, worker) {
  for (let attempt = 0; attempt < 4; attempt++) {
    git(cwd, ['fetch', '--quiet', 'origin', 'main']);
    const head = git(cwd, ['rev-parse', 'refs/remotes/origin/main']).trim();
    const queue = JSON.parse(git(cwd, ['show', head + ':coordination/queue.json']));
    if (!queue.tasks.some(t => t.status === 'complete' && !t.archived)) return 0;
    const root = mkdtempSync(join(tmpdir(), 'factory-coordinate-'));
    const dir = join(root, 'tree');
    try {
      git(cwd, ['worktree', 'add', '--quiet', '--detach', dir, head]);
      const moved = archive(dir);
      git(dir, ['add', '--', 'coordination/queue.json', 'coordination/archive']);
      const tree = git(dir, ['write-tree']).trim();
      const commit = git(dir, ['commit-tree', tree, '-p', head, '-m', worker + ': archive completed tasks (script)']).trim();
      if (git(cwd, ['push', '--quiet', 'origin', commit + ':refs/heads/main'], true) !== null) return moved;
    } finally {
      git(cwd, ['worktree', 'remove', '--force', dir], true);
      rmSync(root, { recursive: true, force: true });
    }
  }
  throw Error('Archive push kept being rejected');
}

export function coordinate(cwd, { worker, log = console.log }) {
  git(cwd, ['fetch', '--quiet', 'origin', 'main']);
  const head = git(cwd, ['rev-parse', 'refs/remotes/origin/main']).trim();
  const queue = JSON.parse(git(cwd, ['show', head + ':coordination/queue.json']));
  const once = (task, reason) => {
    const key = [cwd, task.id, task.status, task.attempts?.length, task.reviews?.length, reason].join('|');
    if (!logged.has(key)) { logged.add(key); log('Coordinator left ' + task.id + ' (' + task.status + '): ' + reason); }
  };
  const moved = [];
  for (const task of queue.tasks.filter(t => PENDING.includes(t.status))) {
    try {
      const first = decide(cwd, task, head);
      if (!first.next) { once(task, first.reason); continue; }
      let applied;
      update(cwd, task.id, worker + ': ' + first.next + ' ' + task.id + ' (script)', (fresh, context) => {
        // Another worker made the transition first: nothing to do or report.
        if (fresh.status !== task.status) throw MOVED;
        // Decide again on what is actually being replaced.
        applied = decide(cwd, fresh, context.head);
        if (!applied.next) throw Error(applied.reason);
        const reason = 'Automatic ' + fresh.status + ' -> ' + applied.next + ': ' + applied.why + '.';
        (fresh.history ??= []).push({ date: context.now, reason, agent_provenance: {
          role: 'C', worker_id: worker, session_id: null, harness: 'coordination/coordinate.mjs', model: null, effort: null,
          routing: 'deterministic script, no inference', contribution: reason, evidence_source: 'origin/main ' + context.head,
          uncertainty: 'Checks refs, paths and recorded fields only; command results are as recorded by the workers.' } });
        fresh.status = applied.next;
      });
      log('Coordinator moved ' + task.id + ' to ' + applied.next);
      moved.push(task.id + ':' + applied.next);
    } catch (e) { if (e !== MOVED) once(task, e.message); }
  }
  const archived = archiveCompleted(cwd, worker);
  if (archived) log('Coordinator archived ' + archived + ' completed tasks');
  return { moved, archived };
}

function selfTest() {
  const root = mkdtempSync(join(tmpdir(), 'factory-coordinate-test-'));
  try {
    const origin = join(root, 'origin.git'), work = join(root, 'work');
    const run = (...args) => git(work, args).trim();
    const put = (file, body) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), body); };
    const commit = () => { run('add', '-A'); run('commit', '--quiet', '-m', 'fixture'); return run('rev-parse', 'HEAD'); };
    git(root, ['init', '--quiet', '--bare', '-b', 'main', origin]);
    git(root, ['clone', '--quiet', origin, work]);
    run('config', 'user.email', 'fixture@example.invalid');
    run('config', 'user.name', 'fixture');
    put('.factory/project.json', JSON.stringify({ policy: { allow: ['src', 'docs', 'test'], deny: ['src/kernel.mjs'] } }));
    put('coordination/queue.json', '{"tasks":[]}\n');
    put('src/kernel.mjs', 'a\n');
    put('test/old.test.mjs', 'a\n');
    const base = commit();
    run('push', '--quiet', 'origin', 'HEAD:main');
    const branch = (name, change) => {
      run('checkout', '--quiet', '--detach', base);
      change();
      const sha = commit();
      run('push', '--quiet', 'origin', 'HEAD:refs/heads/' + name);
      return { branch: name, base_sha: base, head_sha: sha };
    };
    const good = branch('c/good', () => put('src/a.mjs', 'a\n'));
    const added = branch('c/added', () => put('test/new.test.mjs', 'a\n'));
    const kernel = branch('c/kernel', () => put('src/kernel.mjs', 'b\n'));
    const edited = branch('c/edited', () => put('test/old.test.mjs', 'b\n'));
    const deleted = branch('c/deleted', () => rmSync(join(work, 'test/old.test.mjs')));
    const renamed = branch('c/renamed', () => run('mv', 'test/old.test.mjs', 'test/moved.test.mjs'));
    run('checkout', '--quiet', 'main');

    const commands = [{ command: 'c', observed: 'pass' }];
    const attempt = candidate => ({ worker_id: 'i', provenance: {}, commands, candidate });
    const review = (candidate, extra) => ({ worker_id: 'r', provenance: {}, commands, verdict: 'approve', candidate, ...extra });
    const paths = ['src/', 'test/'];
    let n = 0;
    const tasks = [], expected = {}, reasons = {};
    const add = (status, fields, want, why) => {
      const id = 'F-' + String(++n).padStart(3, '0');
      tasks.push({ id, title: 't', kind: 'code', priority: n, depends_on: [], status, claim: null, allowed_paths: paths, ...fields });
      expected[id] = want ?? status;
      if (why) reasons[id] = why;
    };
    const submitted = (candidate, extra, want, why) => add('submitted', { attempts: [attempt(candidate)], ...extra }, want, why);
    const reviewed = (candidate, r, extra, want, why) => add('reviewed', { attempts: [attempt(candidate)], reviews: [r], ...extra }, want, why);
    submitted(good, {}, 'review_ready');
    submitted(added, {}, 'review_ready');
    const only = { allowed_paths: ['src/kernel.mjs'] };
    submitted(kernel, only, 'review_ready');
    const oracle = (candidate, result) => ({ command: 'node docs/tools/base-oracle.mjs --base ' + candidate.base_sha + ' --head ' + candidate.head_sha,
      observed: JSON.stringify({ passed: true, base: candidate.base_sha, head: candidate.head_sha, failures: [], ...result }) });
    const withRuns = (...runs) => review(kernel, { commands: [...commands, ...runs] });
    reviewed(kernel, withRuns(oracle(kernel)), only, 'promotion_ready');
    reviewed(kernel, review(kernel), only, null, /no passing base-oracle/);
    reviewed(kernel, review(kernel), { ...only, kind: 'report' }, 'complete');
    reviewed(kernel, withRuns(oracle(kernel, { base: good.head_sha })), only, null, /no passing base-oracle/);
    reviewed(kernel, withRuns(oracle(kernel, { head: good.head_sha })), only, null, /no passing base-oracle/);
    reviewed(kernel, withRuns(oracle(kernel, { passed: false, failures: ['x'] })), only, null, /no passing base-oracle/);
    reviewed(kernel, withRuns(oracle(kernel), oracle(kernel, { passed: false })), only, null, /no passing base-oracle/);
    reviewed(kernel, withRuns({ ...oracle(kernel), observed: 'passed' }), only, null, /no passing base-oracle/);
    submitted({ ...good, base_sha: kernel.head_sha }, {}, null, /not an ancestor/);
    submitted(good, { kind: 'other' }, null, /unknown task kind/);
    submitted(good, { allowed_paths: [] }, null, /missing allowed_paths/);
    reviewed(good, review(good), {}, 'promotion_ready');
    reviewed(good, review(good), { kind: 'report' }, 'complete');
    add('promoted', { promotion: { integrated_sha: base } }, 'complete');
    submitted({ ...good, head_sha: base }, {}, null, /branch moved/);
    submitted({ ...good, branch: 'c/none' }, {}, null, /branch is missing/);
    submitted(good, { allowed_paths: ['docs/'] }, null, /outside the task/);
    submitted(kernel, {}, null, /protected path/);
    submitted(edited, {}, null, /existing test/);
    submitted(deleted, {}, null, /existing test/);
    submitted(renamed, {}, null, /existing test/);
    submitted({ branch: 'c/good' }, {}, null, /missing candidate/);
    add('submitted', { attempts: [{ candidate: good }] }, null, /missing submission/);
    submitted(good, { claim: { worker_id: 'x' } }, null, /claim/);
    reviewed(good, review(good, { verdict: 'changes_required' }), {}, null, /changes_required/);
    reviewed(good, review(good, { verdict: 'block' }), {}, null, /block/);
    reviewed(good, review(added), {}, null, /latest head_sha/);
    reviewed(good, review(good, { commands: [] }), {}, null, /missing review/);
    reviewed(good, review(good, { worker_id: 'i' }), {}, null, /independent/);
    reviewed(edited, review(edited), {}, null, /existing test/);
    add('promoted', { promotion: { integrated_sha: good.head_sha } }, null, /not on origin/);
    add('promoted', {}, null, /missing integrated_sha/);
    add('blocked', {});

    put('coordination/queue.json', JSON.stringify({ tasks }, null, 2) + '\n');
    commit();
    run('push', '--quiet', 'origin', 'HEAD:main');
    const lines = [];
    const options = { worker: 'w', log: line => lines.push(line) };
    const first = coordinate(work, options);
    assert.equal(first.moved.length, 8);
    assert.equal(first.archived, 3);
    const read = () => { run('fetch', '--quiet', 'origin', 'main'); return JSON.parse(run('show', 'origin/main:coordination/queue.json')); };
    for (const task of read().tasks) {
      assert.equal(task.status, expected[task.id], task.id);
      const before = tasks.find(t => t.id === task.id);
      if (task.archived) {
        const body = JSON.parse(run('show', 'origin/main:coordination/archive/tasks/' + task.id + '.json'));
        assert.equal(body.history.at(-1).agent_provenance.model, null);
      } else if (task.status === before.status) assert.deepEqual(task, before);
      else assert.equal(task.history.at(-1).agent_provenance.model, null);
    }
    for (const [id, why] of Object.entries(reasons))
      assert.match(lines.find(l => l.includes('left ' + id)) ?? '', why, id);
    const count = lines.length, head = run('rev-parse', 'origin/main');
    assert.deepEqual(coordinate(work, options), { moved: [], archived: 0 });
    assert.equal(lines.length, count);
    read();
    assert.equal(run('rev-parse', 'origin/main'), head);

    const publish = queued => {
      run('checkout', '--quiet', '--detach', 'origin/main');
      put('coordination/queue.json', JSON.stringify({ tasks: queued }, null, 2) + '\n');
      commit();
      run('push', '--quiet', 'origin', 'HEAD:main');
    };
    // Another worker moves the second task while the first is being moved.
    const pair = ['F-901', 'F-902'].map(id => ({ id, title: 't', kind: 'code', priority: 1, depends_on: [], status: 'submitted',
      claim: null, allowed_paths: paths, attempts: [attempt(good)] }));
    publish(pair);
    const raced = [];
    const race = coordinate(work, { worker: 'w', log: line => {
      raced.push(line);
      if (line.includes('moved F-901')) publish(read().tasks.map(t => t.id === 'F-902' ? { ...t, status: 'review_ready' } : t));
    } });
    assert.deepEqual(race.moved, ['F-901:review_ready']);
    assert.equal(raced.length, 1, raced.join('; '));

    run('checkout', '--quiet', '--detach', 'origin/main');
    rmSync(join(work, '.factory/project.json'));
    assert.match(decide(work, pair[0], commit()).reason, /policy is missing/);
    console.log('coordinate self-test passed');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes('--self-test')) selfTest();
    else {
      const worker = process.env.FACTORY_WORKER_ID;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(worker ?? '')) throw Error('Set FACTORY_WORKER_ID');
      coordinate(process.cwd(), { worker });
    }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
