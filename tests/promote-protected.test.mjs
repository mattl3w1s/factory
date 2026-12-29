import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promote } from '../coordination/promote.mjs';

const R = { worker: 'R-1', role: 'R' };
const DENY = ['src/kernel.mjs', 'tests', '.factory', '.github', 'package.json', 'mise.toml', 'AGENTS.md'];
const pass = async (dir, checks) => checks.map(c => ({ id: c.id, passed: true }));
const never = async () => { throw Error('must not run'); };

// A candidate, approved with a base-oracle record, held by R in status promoting.
function fixture(t, change, { allowed, record = {}, reviewBase } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'factory-protected-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git'), cwd = join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, cwd], { stdio: 'ignore' });
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = (path, text) => { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), text); };
  const commit = message => { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'fixture');
  for (const path of ['src/kernel.mjs', 'tests/a.test.mjs', 'AGENTS.md', 'package.json', 'mise.toml', '.github/ci.yml']) write(path, path + '\n');
  write('.factory/project.json', JSON.stringify({ policy: { deny: DENY }, checks: [{ id: 'unit', kind: 'docker', image: 'x', argv: ['t'] }] }));
  const base = commit('base');
  git('push', '-q', 'origin', 'HEAD:main');
  git('checkout', '-q', '-b', 'candidate');
  change({ write, git });
  const head = commit('candidate');
  git('push', '-q', 'origin', 'candidate');
  const paths = git('diff', '--name-only', '--no-renames', base, head).split('\n');
  const oracle = { passed: true, base, head, failures: [], ...record };
  const task = { id: 'F-001', title: 't', status: 'promoting', allowed_paths: allowed ?? paths, acceptance: ['a'],
    claim: { worker_id: R.worker, role: 'R' },
    attempts: [{ worker_id: 'I-1', candidate: { branch: 'candidate', base_sha: base, head_sha: head, changed_paths: paths } }],
    reviews: [{ worker_id: 'R-2', verdict: 'approve', candidate: { base_sha: reviewBase ?? base, head_sha: head },
      commands: [{ command: 'node docs/tools/base-oracle.mjs --base ' + base + ' --head ' + head, observed: JSON.stringify(oracle) }] }] };
  git('checkout', '-q', 'main');
  write('coordination/queue.json', JSON.stringify({ tasks: [task] }));
  commit('queue'); git('push', '-q', 'origin', 'HEAD:main');
  const main = () => (git('fetch', '-q', 'origin'), git('rev-parse', 'origin/main'));
  const push = (path, text) => { write(path, text); commit('later'); git('push', '-q', 'origin', 'HEAD:main'); };
  return { cwd, git, task, main, push };
}

const kernel = ({ write }) => { write('src/kernel.mjs', 'changed\n'); write('tests/new.test.mjs', 'new\n'); };

async function refused(f, reason, verify = never) {
  const before = f.main();
  const result = await promote(f.cwd, f.task, R, { verify });
  assert.equal(result.done, false);
  assert.match(result.reason, reason);
  assert.equal(f.main(), before);
}

test('a protected change named file by file and passing the oracle twice is merged', async t => {
  const f = fixture(t, kernel), roots = [];
  const result = await promote(f.cwd, f.task, R, { verify: (dir, checks) => { roots.push(dir); return pass(dir, checks); } });
  assert.equal(result.done, true, result.reason);
  assert.ok(roots.some(r => r.includes('factory-oracle-')), 'oracle reran');
  f.main();
  assert.equal(f.git('show', 'origin/main:src/kernel.mjs'), 'changed');
  const done = JSON.parse(f.git('show', 'origin/main:coordination/queue.json')).tasks[0];
  assert.equal(done.status, 'promoted');
  assert.match(JSON.stringify(done.promotion), /base-oracle/);
});

test('a protected file covered only by a prefix is refused', async t => {
  await refused(fixture(t, kernel, { allowed: ['src/', 'tests/'] }), /Protected path/);
});

test('a missing, failing or mismatched oracle record is refused', async t => {
  const other = '0'.repeat(40);
  for (const options of [{ record: { passed: false, failures: ['x'] } }, { record: { failures: ['x'] } },
    { record: { base: other } }, { record: { head: other } }, { reviewBase: other }])
    await refused(fixture(t, kernel, options), /no passing base-oracle/);
  const f = fixture(t, kernel);
  f.task.reviews[0].commands = [{ command: 'node --test', observed: 'pass' }];
  await refused(f, /no passing base-oracle/);
});

test('an oracle failure on the integrated tree is refused', async t => {
  const verify = async (dir, checks) => checks.map(c => ({ id: c.id, passed: !dir.includes('factory-oracle-') }));
  await refused(fixture(t, kernel), /base oracle did not pass: check failed/, verify);
});

test('existing tests and configuration are never merged by the script', async t => {
  const changes = [
    ({ write }) => write('tests/a.test.mjs', 'weaker\n'),
    ({ git }) => git('rm', '-q', 'tests/a.test.mjs'),
    ({ git }) => git('mv', 'tests/a.test.mjs', 'tests/b.test.mjs'),
    ({ write }) => write('.factory/project.json', '{}'),
    ({ write }) => write('.github/ci.yml', 'x'),
    ({ write }) => write('package.json', 'x'),
    ({ write }) => write('mise.toml', 'x'),
  ];
  for (const change of changes) await refused(fixture(t, change), /Protected path/);
});

test('renaming a protected file away needs its old name in the task', async t => {
  const f = fixture(t, ({ git }) => git('mv', 'src/kernel.mjs', 'src/moved.mjs'), { allowed: ['src/moved.mjs'] });
  await refused(f, /path outside the task/);
});

test('the earlier refusals still apply to protected changes', async t => {
  await refused(fixture(t, kernel, { allowed: ['src/kernel.mjs'] }), /path outside the task/);

  const moved = fixture(t, kernel);
  moved.git('push', '-qf', 'origin', 'origin/main:refs/heads/candidate');
  await refused(moved, /branch moved/);

  const code = fixture(t, kernel);
  code.push('src/other.mjs', 'x');
  await refused(code, /code on main changed/);

  const conflict = fixture(t, ({ write }) => write('AGENTS.md', 'theirs\n'));
  conflict.push('AGENTS.md', 'ours\n');
  await refused(conflict, /do not apply cleanly/);

  await refused(fixture(t, kernel), /check did not pass/, async (dir, checks) => checks.map(c => ({ id: c.id, passed: false })));
});
