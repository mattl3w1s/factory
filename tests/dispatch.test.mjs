import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brief, claim, discard, handoff, outline, prepare } from '../coordination/work.mjs';
import { promote } from '../coordination/promote.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'factory-dispatch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git'), cwd = join(root, 'work');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, cwd], { stdio: 'ignore' });
  git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'fixture');
  mkdirSync(join(cwd, 'coordination'));
  writeFileSync(join(cwd, 'coordination/queue.json'), JSON.stringify({ tasks: [{ id: 'F-001', title: 't', status: 'ready',
    allowed_paths: ['docs/'], acceptance: ['a'], claim: null }] }));
  git('add', '-A'); git('commit', '-qm', 'base'); git('push', '-q', 'origin', 'HEAD:main');
  const start = git('rev-parse', 'HEAD');
  const commands = [{ command: 'node --test', observed: 'pass' }];
  const I = { worker: 'I-1', role: 'I' }, R = { worker: 'R-1', role: 'R' };

  return { cwd, git, start, commands, I, R };
}

function candidateIn({ cwd, git, start, commands }, file, branch) {
  git('checkout', '-q', '-B', branch, start);
  mkdirSync(join(cwd, file, '..'), { recursive: true }); writeFileSync(join(cwd, file), 'x');
  git('add', '-A'); git('commit', '-qm', branch); git('push', '-qf', 'origin', branch);
  return { branch, head_sha: git('rev-parse', 'HEAD'), summary: 's', commands };
}

function coordinate({ cwd, git }, status) {
  git('fetch', '-q', 'origin'); git('checkout', '-q', '--detach', 'origin/main');
  const queue = JSON.parse(git('show', 'HEAD:coordination/queue.json'));
  queue.tasks[0].status = status;
  writeFileSync(join(cwd, 'coordination/queue.json'), JSON.stringify(queue));
  git('commit', '-qam', status); git('push', '-q', 'origin', 'HEAD:main');
}

test('claim, submit, review and promote without touching the checkout', t => {
  const f = fixture(t), { cwd, git, start, commands, I, R } = f;
  assert.throws(() => claim(cwd, 'F-001', R), /not claimable/);
  assert.equal(claim(cwd, 'F-001', I).claim.base_sha, start);
  assert.throws(() => claim(cwd, 'F-001', { worker: 'I-2', role: 'I' }), /not claimable/);

  const candidate = (file, branch) => candidateIn(f, file, branch);
  assert.throws(() => handoff(cwd, 'submit', 'F-001', I, candidate('src/kernel.mjs', 'bad')), /outside allowed_paths/);
  const good = candidate('docs/a.md', 'good');
  assert.throws(() => handoff(cwd, 'submit', 'F-001', I, { ...good, commands: [] }), /commands/);
  assert.equal(handoff(cwd, 'submit', 'F-001', I, good).status, 'submitted');
  assert.equal(git('status', '--porcelain'), '');

  coordinate(f, 'review_ready');
  claim(cwd, 'F-001', R);
  assert.throws(() => handoff(cwd, 'review', 'F-001', R, { verdict: 'approve', head_sha: start, summary: 's', commands }), /reviewed candidate head/);
  const reviewed = handoff(cwd, 'review', 'F-001', R, { verdict: 'approve', head_sha: good.head_sha, summary: 'ok', commands });
  assert.equal(reviewed.status, 'reviewed');
  assert.equal(brief(reviewed).review.verdict, 'approve');
  assert.ok(!JSON.stringify(brief(reviewed)).includes('provenance'));

  coordinate(f, 'promotion_ready');
  claim(cwd, 'F-001', R);
  assert.throws(() => handoff(cwd, 'promote', 'F-001', R, { integrated_sha: good.head_sha, integration_base: start, commands }), /already on origin/);
  git('fetch', '-q', 'origin'); git('checkout', '-q', '--detach', 'origin/main');
  const base = git('rev-parse', 'HEAD');
  git('cherry-pick', good.head_sha); git('push', '-q', 'origin', 'HEAD:main');
  const done = handoff(cwd, 'promote', 'F-001', R, { integrated_sha: git('rev-parse', 'HEAD'), integration_base: base, commands });
  assert.equal(done.status, 'promoted');
  assert.equal(done.claim, null);
});

function approved(f) {
  const { cwd, git, commands, I, R } = f;
  claim(cwd, 'F-001', I);
  const good = candidateIn(f, 'docs/a.md', 'good');
  handoff(cwd, 'submit', 'F-001', I, good);
  coordinate(f, 'review_ready');
  claim(cwd, 'F-001', R);
  handoff(cwd, 'review', 'F-001', R, { verdict: 'approve', head_sha: good.head_sha, summary: 'ok', commands });
  coordinate(f, 'promotion_ready');
  const task = claim(cwd, 'F-001', R);
  mkdirSync(join(cwd, '.factory'), { recursive: true });
  writeFileSync(join(cwd, '.factory/project.json'), JSON.stringify({ policy: { deny: ['src/kernel.mjs'] }, checks: [{ id: 'unit', kind: 'docker', image: 'x', argv: ['t'] }] }));
  git('fetch', '-q', 'origin');
  return task;
}
const main = f => (f.git('fetch', '-q', 'origin'), f.git('rev-parse', 'origin/main'));

test('an approved candidate is merged without a model only when its check passes', async t => {
  const f = fixture(t), task = approved(f), before = main(f);
  const failing = await promote(f.cwd, task, f.R, { verify: async (dir, checks) => checks.map(c => ({ id: c.id, passed: false })) });
  assert.match(failing.reason, /check did not pass/);
  assert.equal(main(f), before);

  const merged = await promote(f.cwd, task, f.R, { verify: async (dir, checks) => checks.map(c => ({ id: c.id, passed: true })) });
  assert.equal(merged.done, true);
  main(f);
  const queue = JSON.parse(f.git('show', 'origin/main:coordination/queue.json'));
  assert.equal(queue.tasks[0].status, 'promoted');
  assert.equal(queue.tasks[0].promotion.provenance.model, null);
  assert.equal(f.git('show', 'origin/main:docs/a.md'), 'x');
});

test('a change to the same file on main is left for a model', async t => {
  const f = fixture(t), task = approved(f);
  f.git('checkout', '-q', '--detach', 'origin/main');
  mkdirSync(join(f.cwd, 'docs'), { recursive: true }); writeFileSync(join(f.cwd, 'docs/a.md'), 'other');
  f.git('add', 'docs/a.md'); f.git('commit', '-qm', 'other'); f.git('push', '-q', 'origin', 'HEAD:main');
  const before = main(f);
  const result = await promote(f.cwd, task, f.R, { verify: async () => { throw Error('must not run'); } });
  assert.equal(result.done, false);
  assert.equal(main(f), before);
});

test('other code merged since review is left for a model', async t => {
  const f = fixture(t), task = approved(f);
  f.git('checkout', '-q', '--detach', 'origin/main');
  mkdirSync(join(f.cwd, 'src'), { recursive: true }); writeFileSync(join(f.cwd, 'src/other.mjs'), 'export const x=1;');
  f.git('add', 'src/other.mjs'); f.git('commit', '-qm', 'code'); f.git('push', '-q', 'origin', 'HEAD:main');
  const before = main(f);
  const result = await promote(f.cwd, task, f.R, { verify: async () => { throw Error('must not run'); } });
  assert.match(result.reason, /code on main changed/);
  assert.equal(main(f), before);
});

test('the outline lists top-level names with line numbers and is bounded', () => {
  const read = () => ['const a = 1;', '  const inner = 2;', 'export async function run() {}', 'class Store {}'].join('\n');
  const text = outline(['web/', 'docs/x.md'], p => p === 'web/' ? ['web/app.js', 'web/style.css'] : [p], read);
  assert.match(text, /web\/app\.js \(4 lines\) a:1 run:3 Store:4$/);
  assert.doesNotMatch(text, /inner|style|x\.md/);
  assert.equal(outline(['docs/x.md'], p => [p], read), '');
  assert.ok(outline(['web/'], () => Array.from({ length: 12 }, (_, i) => i + '.js'), read, 100).length < 140);
});

test('a prepared worktree is pinned to the claim base, reused and removable', t => {
  const f = fixture(t), task = claim(f.cwd, 'F-001', f.I);
  f.git('fetch', '-q', 'origin');
  const ready = prepare(f.cwd, task);
  t.after(() => rmSync(ready.dir, { recursive: true, force: true }));
  assert.equal(ready.sha, f.start);
  writeFileSync(join(ready.dir, 'unfinished.txt'), 'x');
  assert.equal(prepare(f.cwd, task).dir, ready.dir);
  assert.equal(readFileSync(join(ready.dir, 'unfinished.txt'), 'utf8'), 'x');
  assert.equal(f.git('status', '--porcelain', '--untracked-files=no'), '');
  discard(f.cwd, ready.dir);
  assert.ok(!existsSync(ready.dir));
  assert.equal(prepare(f.cwd, { id: 'F-001', status: 'promoting' }), null);
});

test('protected paths, including whole directories, are never merged without a model', async t => {
  for (const policy of [{ deny: ['docs'] }, { deny: ['docs/a.md'] }, { allow: ['src'] }]) {
    const f = fixture(t), task = approved(f);
    writeFileSync(join(f.cwd, '.factory/project.json'), JSON.stringify({ policy, checks: [{ id: 'unit', kind: 'docker', image: 'x', argv: ['t'] }] }));
    const before = main(f);
    const result = await promote(f.cwd, task, f.R, { verify: async () => { throw Error('must not run'); } });
    assert.match(result.reason, /Protected path|write scope/);
    assert.equal(main(f), before);
  }
});
