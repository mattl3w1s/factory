import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brief, claim, handoff } from '../coordination/work.mjs';

test('claim, submit, review and promote without touching the checkout', t => {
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

  assert.throws(() => claim(cwd, 'F-001', R), /not claimable/);
  assert.equal(claim(cwd, 'F-001', I).claim.base_sha, start);
  assert.throws(() => claim(cwd, 'F-001', { worker: 'I-2', role: 'I' }), /not claimable/);

  const candidate = (file, branch) => {
    git('checkout', '-q', '-B', branch, start);
    mkdirSync(join(cwd, file, '..'), { recursive: true }); writeFileSync(join(cwd, file), 'x');
    git('add', '-A'); git('commit', '-qm', branch); git('push', '-qf', 'origin', branch);
    return { branch, head_sha: git('rev-parse', 'HEAD'), summary: 's', commands };
  };
  assert.throws(() => handoff(cwd, 'submit', 'F-001', I, candidate('src/kernel.mjs', 'bad')), /outside allowed_paths/);
  const good = candidate('docs/a.md', 'good');
  assert.throws(() => handoff(cwd, 'submit', 'F-001', I, { ...good, commands: [] }), /commands/);
  assert.equal(handoff(cwd, 'submit', 'F-001', I, good).status, 'submitted');
  assert.equal(git('status', '--porcelain'), '');

  // Coordinator steps.
  const coordinate = status => {
    git('fetch', '-q', 'origin'); git('checkout', '-q', '--detach', 'origin/main');
    const path = join(cwd, 'coordination/queue.json');
    const queue = JSON.parse(git('show', 'HEAD:coordination/queue.json'));
    queue.tasks[0].status = status;
    writeFileSync(path, JSON.stringify(queue)); git('commit', '-qam', status); git('push', '-q', 'origin', 'HEAD:main');
  };
  coordinate('review_ready');
  claim(cwd, 'F-001', R);
  assert.throws(() => handoff(cwd, 'review', 'F-001', R, { verdict: 'approve', head_sha: start, summary: 's', commands }), /reviewed candidate head/);
  const reviewed = handoff(cwd, 'review', 'F-001', R, { verdict: 'approve', head_sha: good.head_sha, summary: 'ok', commands });
  assert.equal(reviewed.status, 'reviewed');
  assert.equal(brief(reviewed).review.verdict, 'approve');
  assert.ok(!JSON.stringify(brief(reviewed)).includes('provenance'));

  coordinate('promotion_ready');
  claim(cwd, 'F-001', R);
  assert.throws(() => handoff(cwd, 'promote', 'F-001', R, { integrated_sha: good.head_sha, integration_base: start, commands }), /already on origin/);
  git('fetch', '-q', 'origin'); git('checkout', '-q', '--detach', 'origin/main');
  const base = git('rev-parse', 'HEAD');
  git('cherry-pick', good.head_sha); git('push', '-q', 'origin', 'HEAD:main');
  const done = handoff(cwd, 'promote', 'F-001', R, { integrated_sha: git('rev-parse', 'HEAD'), integration_base: base, commands });
  assert.equal(done.status, 'promoted');
  assert.equal(done.claim, null);
});
