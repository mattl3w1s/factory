import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterStop, promote } from '../coordination/promote.mjs';
import { handoff, review } from '../coordination/work.mjs';

const R = { worker: 'R-1', role: 'R' };
const commands = [{ command: 'node --test', observed: 'pass' }];
const passed = head => ({ head_sha: head, checks: [{ id: 'unit', passed: true }] });
const pass = async (dir, checks) => checks.map(c => ({ id: c.id, passed: true }));
const fail = async (dir, checks) => checks.map(c => ({ id: c.id, passed: false }));
const down = async (dir, checks) => checks.map(c => ({ id: c.id, passed: false, category: 'infrastructure', error: 'no image' }));

// A code candidate, held by R in the given status.
function fixture(t, { status = 'promoting', record = passed, file = 'docs/a.md', content = 'new\n', check = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'factory-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git'), cwd = join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, cwd], { stdio: 'ignore' });
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = (path, text) => { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), text); };
  const commit = message => { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'fixture');
  write('tests/a.test.mjs', 'a\n');
  write('.factory/project.json', JSON.stringify({ policy: { deny: ['tests', 'src/kernel.mjs'] },
    checks: [{ id: 'unit', kind: 'docker', image: 'x', argv: ['t'], ...check }] }));
  const base = commit('base');
  git('push', '-q', 'origin', 'HEAD:main');
  git('checkout', '-q', '-b', 'candidate');
  write(file, content);
  const head = commit('candidate');
  git('push', '-q', 'origin', 'candidate');
  const candidate = { branch: 'candidate', base_sha: base, head_sha: head, changed_paths: [file] };
  const oracle = { command: 'node docs/tools/base-oracle.mjs', observed: JSON.stringify({ passed: true, base, head, failures: [] }) };
  const task = { id: 'F-001', title: 't', kind: 'code', status, allowed_paths: [file], acceptance: ['a'],
    claim: { worker_id: R.worker, role: 'R', claimed_at: '2026-01-01T00:00:00Z' },
    attempts: [{ worker_id: 'I-1', candidate }],
    reviews: status === 'promoting' ? [{ worker_id: 'R-2', verdict: 'approve', candidate, commands: [oracle],
      ...(record ? { project_checks: record(head) } : {}) }] : [] };
  git('checkout', '-q', 'main');
  write('coordination/queue.json', JSON.stringify({ tasks: [task] }));
  commit('queue'); git('push', '-q', 'origin', 'HEAD:main');
  const main = () => (git('fetch', '-q', 'origin'), git('rev-parse', 'origin/main'));
  const stored = () => (main(), JSON.parse(git('show', 'origin/main:coordination/queue.json')).tasks[0]);
  const push = (path, text) => { write(path, text); commit('later'); git('push', '-q', 'origin', 'HEAD:main'); };
  return { cwd, task, head, main, stored, push };
}

// Runs the script and the dispatcher's decision; nothing may reach main but a block record.
async function stops(f, verify, next) {
  const before = f.main();
  const result = await promote(f.cwd, f.task, R, { verify });
  assert.equal(result.done, false);
  assert.equal(f.main(), before);
  assert.equal(afterStop(f.cwd, f.task.id, R, result), next, result.reason);
  if (next !== 'blocked') assert.equal(f.main(), before);
  return result;
}

function blocked(f, id) {
  const task = f.stored();
  assert.equal(task.status, 'blocked');
  assert.equal(task.claim, null);
  assert.ok(task.history.at(-1).reason.startsWith('Blocked:'));
  assert.ok(task.history.at(-1).reason.includes(id));
  assert.equal(task.promotion, undefined);
}

test('a failed check blocks the task and dispatches no promoter', async t => {
  const f = fixture(t);
  await stops(f, fail, 'blocked');
  blocked(f, 'check did not pass: unit');
});

test('a failed tool self-test blocks the task', async t => {
  const f = fixture(t, { file: 'docs/tools/x.mjs', content: '// --self-test\n' });
  const verify = async (dir, checks) => checks.map(c => ({ id: c.id, passed: c.id !== 'self-test-0' }));
  await stops(f, verify, 'blocked');
  blocked(f, 'self-test-0');
});

test('a failed base oracle blocks the task', async t => {
  const f = fixture(t, { file: 'src/kernel.mjs' });
  const verify = async (dir, checks) => checks.map(c => ({ id: c.id, passed: !dir.includes('factory-oracle-') }));
  await stops(f, verify, 'blocked');
  blocked(f, 'base-oracle');
});

test('tests that already fail on main block the task', async t => {
  const f = fixture(t, { check: { inventory: 'tap' } });
  let calls = 0;
  const verify = async (dir, checks) => { const first = !calls++; return checks.map(c => ({ id: c.id, passed: !first, tests: ['a'] })); };
  await stops(f, verify, 'blocked');
  blocked(f, 'unit');
});

test('an infrastructure failure leaves the task unmerged, unblocked and undispatched', async t => {
  const throws = async () => { throw Error('docker not running'); };
  const none = async () => [];
  for (const options of [{}, { check: { inventory: 'tap' } }]) for (const verify of [down, throws, none]) {
    const f = fixture(t, options);
    const result = await stops(f, verify, 'wait');
    assert.match(result.reason, /infrastructure/);
    assert.equal(f.stored().status, 'promoting');
  }
  const f = fixture(t, { file: 'src/kernel.mjs' });
  const verify = async (dir, checks, emit) => {
    if (!dir.includes('factory-oracle-')) return pass(dir, checks);
    const outcomes = await down(dir, checks);
    for (const o of outcomes) emit('check.result', o);
    return outcomes;
  };
  await stops(f, verify, 'wait');
  assert.equal(f.stored().status, 'promoting');
});

test('code moved on main still dispatches a model promoter', async t => {
  const f = fixture(t);
  f.push('src/other.mjs', 'x');
  const result = await stops(f, pass, 'dispatch');
  assert.match(result.reason, /code on main changed/);
  assert.equal(f.stored().status, 'promoting');
});

test('an approval without a passing record is not merged', async t => {
  const other = () => passed('0'.repeat(40));
  const failed = head => ({ head_sha: head, checks: [{ id: 'unit', passed: false }] });
  const empty = head => ({ head_sha: head, checks: [] });
  for (const record of [null, other, failed, empty]) {
    const f = fixture(t, { record });
    assert.throws(() => handoff(f.cwd, 'promote', 'F-001', R, { integrated_sha: f.head, integration_base: f.head, commands }), /integrated_sha|project-check record/);
    await stops(f, pass, 'blocked');
    blocked(f, 'project-check record');
  }
});

test('approving a code task runs the checks on the candidate head', async t => {
  const f = fixture(t, { status: 'reviewing' });
  const record = { verdict: 'approve', head_sha: f.head, summary: 's', commands, project_checks: passed(f.head) };
  assert.throws(() => handoff(f.cwd, 'review', 'F-001', R, { ...record, project_checks: undefined }), /project-check record/);
  await assert.rejects(review(f.cwd, 'F-001', R, record, { verify: fail }), /check failed: unit/);
  await assert.rejects(review(f.cwd, 'F-001', R, record, { verify: down }), /infrastructure/);
  assert.equal(f.stored().status, 'reviewing');
  let checked;
  const verify = async (dir, checks) => {
    checked = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    return pass(dir, checks);
  };
  const task = await review(f.cwd, 'F-001', R, { ...record, project_checks: undefined }, { verify });
  assert.equal(checked, f.head);
  assert.equal(task.status, 'reviewed');
  assert.deepEqual(f.stored().reviews[0].project_checks, passed(f.head));
});
