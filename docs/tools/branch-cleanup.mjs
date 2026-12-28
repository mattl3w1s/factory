// Delete candidate branches and worktrees whose reviewed commits are merged.
// Lists by default. Anything that cannot be shown to be merged is kept.
// Usage: node docs/tools/branch-cleanup.mjs HYDRATED_QUEUE [--apply] | --self-test
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;
const DONE = ['promoted', 'complete'];

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  return { ok: !r.error && r.status === 0, status: r.status, out: (r.stdout ?? '').trim() };
}
function must(cwd, args) {
  const r = git(cwd, args);
  if (!r.ok) throw Error('Git operation failed: ' + args[0]);
  return r.out;
}

const candidates = task => (task.attempts ?? []).map(a => a?.candidate).filter(Boolean);

// The reviewed head of a merged code task, or null.
function mergedHead(cwd, task) {
  const { reviewed_head: head, integrated_sha: sha } = task.promotion ?? {};
  if (task.kind !== 'code' || !DONE.includes(task.status) || !SHA.test(head ?? '') || !SHA.test(sha ?? '')) return null;
  return git(cwd, ['merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main']).ok ? head : null;
}

// Every task that names a branch must agree before it can be deleted.
function keepReason(tasks, branch, head, merged) {
  if (!tasks.length) return 'unknown';
  if (tasks.some(t => t.kind !== 'code')) return 'report-evidence';
  if (tasks.some(t => t.status === 'blocked')) return 'blocked';
  if (tasks.some(t => !merged.get(t))) return 'unmerged';
  if (tasks.some(t => merged.get(t) === head)) return null;
  // An earlier attempt that was never merged, as opposed to a branch that changed.
  return tasks.some(t => candidates(t).some(c => c.branch === branch && c.head_sha === head)) ? 'unmerged' : 'moved';
}

// Removing a worktree discards whatever git would not report, so require nothing at all.
function dirtyReason(path) {
  const status = git(path, ['status', '--porcelain', '--ignored', '--untracked-files=all', '--ignore-submodules=none']);
  const index = git(path, ['ls-files', '-v']);
  if (!status.ok || !index.ok) return 'unreadable';
  // Lowercase or S marks files whose changes status does not show.
  return status.out || /^[a-zS] /m.test(index.out) ? 'has-files' : null;
}

function worktrees(cwd) {
  // The first entry is the main checkout, which is never a candidate for removal.
  return must(cwd, ['worktree', 'list', '--porcelain']).split('\n\n').slice(1).map(block => ({
    path: /^worktree (.*)$/m.exec(block)?.[1], head: /^HEAD (.*)$/m.exec(block)?.[1], locked: /^locked/m.test(block),
  }));
}

export function cleanup(cwd, queue, { apply = false, only } = {}) {
  must(cwd, ['fetch', '--quiet', 'origin', 'main']);
  const merged = new Map(queue.tasks.map(t => [t, mergedHead(cwd, t)]));
  const report = { applied: apply, branches: { delete: [], kept: {} }, worktrees: { remove: [], kept: {} } };
  const keep = (group, reason, name) => (group.kept[reason] ??= []).push(name);

  // Worktrees first: a failure there must not depend on the branch still existing.
  const heads = new Set(queue.tasks.filter(t => !only || t.id === only).map(t => merged.get(t)).filter(Boolean));
  const current = must(cwd, ['rev-parse', '--show-toplevel']);
  for (const w of worktrees(cwd)) {
    if (!heads.has(w.head)) continue;
    const reason = w.path === current ? 'current' : w.locked ? 'locked' : !existsSync(w.path) ? 'missing' : dirtyReason(w.path);
    if (reason) keep(report.worktrees, reason, w.path);
    else if (apply && !git(cwd, ['worktree', 'remove', w.path]).ok) keep(report.worktrees, 'remove-failed', w.path);
    else report.worktrees.remove.push(w.path);
  }

  for (const line of must(cwd, ['ls-remote', '--heads', 'origin']).split('\n').filter(Boolean)) {
    const [head, ref] = line.split('\t');
    const branch = ref.slice('refs/heads/'.length);
    const tasks = queue.tasks.filter(t => candidates(t).some(c => c.branch === branch));
    if (only && !tasks.some(t => t.id === only)) continue;
    const reason = branch === 'main' ? 'main' : keepReason(tasks, branch, head, merged);
    if (reason) keep(report.branches, reason, branch);
    else if (apply && !git(cwd, ['push', '--quiet', '--force-with-lease=' + ref + ':' + head, 'origin', ':' + ref]).ok)
      keep(report.branches, 'delete-failed', branch);
    else report.branches.delete.push(branch);
  }
  return report;
}

function selfTest() {
  const root = mkdtempSync(join(tmpdir(), 'factory-cleanup-'));
  try {
    const bare = join(root, 'origin.git'), repo = join(root, 'repo');
    must(root, ['init', '--quiet', '--bare', '-b', 'main', bare]);
    must(root, ['clone', '--quiet', bare, repo]);
    for (const [k, v] of [['user.email', 'fixture@example.invalid'], ['user.name', 'fixture']]) must(repo, ['config', k, v]);
    const commit = name => {
      writeFileSync(join(repo, name), name);
      must(repo, ['add', name]);
      must(repo, ['commit', '--quiet', '-m', name]);
      return must(repo, ['rev-parse', 'HEAD']);
    };
    writeFileSync(join(repo, '.gitignore'), 'ignored\n');
    must(repo, ['add', '.gitignore']);
    const base = commit('base');
    must(repo, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main']);
    const reviewed = commit('reviewed'), other = commit('other');
    must(repo, ['checkout', '--quiet', '--detach', base]);
    const push = (branch, sha) => must(repo, ['push', '--quiet', 'origin', sha + ':refs/heads/' + branch]);
    const task = (id, branch, extra = {}) => ({ id, kind: 'code', status: 'promoted',
      attempts: [{ candidate: { branch, head_sha: reviewed } }], promotion: { reviewed_head: reviewed, integrated_sha: base }, ...extra });
    const tasks = [
      task('promoted', 'promoted'),
      task('complete', 'complete', { status: 'complete' }),
      task('unmerged', 'unmerged', { status: 'reviewed', promotion: undefined }),
      task('offmain', 'offmain', { promotion: { reviewed_head: reviewed, integrated_sha: other } }),
      task('blocked', 'blocked', { status: 'blocked' }),
      task('report', 'report', { kind: 'report', status: 'complete' }),
      task('moved', 'moved'),
      task('retry', 'retry-2', { attempts: [{ candidate: { branch: 'retry-1', head_sha: other } }, { candidate: { branch: 'retry-2', head_sha: reviewed } }] }),
      task('shared-done', 'shared'),
      task('shared-open', 'shared', { status: 'claimed', promotion: undefined }),
    ];
    for (const b of ['promoted', 'complete', 'unmerged', 'offmain', 'blocked', 'report', 'retry-2', 'shared', 'stray']) push(b, reviewed);
    push('moved', other);
    push('retry-1', other);
    const trees = {};
    for (const [name, sha] of [['clean', reviewed], ['changed', reviewed], ['untracked', reviewed], ['ignored', reviewed],
      ['hidden', reviewed], ['locked', reviewed], ['elsewhere', other]]) {
      trees[name] = join(root, 'wt-' + name);
      must(repo, ['worktree', 'add', '--quiet', '--detach', trees[name], sha]);
    }
    writeFileSync(join(trees.changed, 'base'), 'edit');
    writeFileSync(join(trees.untracked, 'new'), 'x');
    writeFileSync(join(trees.ignored, 'ignored'), 'x');
    must(trees.hidden, ['update-index', '--assume-unchanged', 'base']);
    writeFileSync(join(trees.hidden, 'base'), 'edit');
    must(repo, ['worktree', 'lock', trees.locked]);

    const names = () => must(repo, ['ls-remote', '--heads', 'origin']).split('\n').map(l => l.split('refs/heads/')[1]);
    const before = names();
    const one = cleanup(repo, { tasks }, { only: 'complete' });
    assert.deepEqual(one.branches, { delete: ['complete'], kept: {} });

    const listed = cleanup(repo, { tasks });
    assert.deepEqual(listed.branches.delete.sort(), ['complete', 'promoted', 'retry-2']);
    assert.deepEqual(Object.fromEntries(Object.entries(listed.branches.kept).map(([k, v]) => [k, v.sort()])), {
      main: ['main'], unknown: ['stray'], 'report-evidence': ['report'], blocked: ['blocked'],
      unmerged: ['offmain', 'retry-1', 'shared', 'unmerged'], moved: ['moved'],
    });
    assert.deepEqual(names(), before);
    assert.ok(Object.values(trees).every(existsSync));

    const queueFile = join(root, 'queue.json');
    writeFileSync(queueFile, JSON.stringify({ tasks }));
    const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), queueFile, '--apply'], { cwd: repo, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const applied = JSON.parse(run.stdout);
    assert.deepEqual(names(), before.filter(b => !['complete', 'promoted', 'retry-2'].includes(b)));
    assert.equal(applied.worktrees.remove.length, 1);
    assert.equal(applied.worktrees.kept['has-files'].length, 4);
    assert.equal(applied.worktrees.kept.locked.length, 1);
    for (const [name, path] of Object.entries(trees)) assert.equal(existsSync(path), name !== 'clean', name);

    // A rejected deletion is reported and the branch stays.
    push('promoted', reviewed);
    writeFileSync(join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    assert.deepEqual(cleanup(repo, { tasks }, { apply: true, only: 'promoted' }).branches.kept, { 'delete-failed': ['promoted'] });
    assert.ok(names().includes('promoted'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log('branch cleanup self-test passed');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--self-test') selfTest();
    else {
      const file = args.find(a => a !== '--apply');
      if (!file || args.length > (args.includes('--apply') ? 2 : 1)) throw Error('Usage: branch-cleanup.mjs HYDRATED_QUEUE [--apply] | --self-test');
      const report = cleanup(process.cwd(), JSON.parse(readFileSync(file, 'utf8')), { apply: args.includes('--apply') });
      const counts = group => Object.fromEntries(Object.entries(group.kept).map(([k, v]) => [k, v.length]));
      console.log(JSON.stringify({ ...report, kept_counts: { branches: counts(report.branches), worktrees: counts(report.worktrees) } }, null, 2));
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
