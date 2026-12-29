// Merge an approved candidate without a model, including a protected change that
// meets the protected-change rule in coordination/README.md. Anything unusual (conflict,
// interference, failed check) returns a reason and leaves main untouched, and
// the dispatcher hands the task to a model worker as before.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkScope, loadProject, missingTests, verifyChecks } from '../src/kernel.mjs';
// Imported from this checkout, so the candidate cannot replace its own oracle.
import { baseOracle } from '../docs/tools/base-oracle.mjs';
import { checksRecorded, handoff } from './work.mjs';

function git(cwd, args, allowFail) {
  const r = spawnSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    if (allowFail) return null;
    throw Error('git ' + args[0] + ' failed');
  }
  return r.stdout.trim();
}
const inside = (path, allowed) => allowed.some(a => a.endsWith('/') ? path.startsWith(a) : path === a);
// Never merged by this script. Case is folded because macOS would.
const MANUAL = /^(\.factory|\.github)(\/|$)|^(package\.json|mise\.toml)$/i;

// The approval must carry docs/tools/base-oracle.mjs output (the JSON line it
// printed) for exactly this base and head, and every such run must have passed.
function oracleRecorded(review, { base_sha: base, head_sha: head }) {
  if (review.candidate.base_sha !== base) return false;
  const runs = (review.commands ?? []).flatMap(({ command, observed }) => {
    if (!String(command).includes('docs/tools/base-oracle.mjs')) return [];
    try {
      const result = JSON.parse(observed);
      return result?.base === base && result.head === head ? [result] : [];
    } catch { return []; }
  });
  return runs.length > 0 && runs.every(r => r.passed === true && Array.isArray(r.failures) && !r.failures.length);
}

// `stop` marks the reasons no model may work around: 'failed' and 'unrecorded'
// block the task, 'infrastructure' judges nothing and leaves it for a retry.
const failedCheck = (reason, check) => ({ done: false, stop: 'failed', check, reason });
const unavailable = (check, error) => ({ done: false, stop: 'infrastructure', check,
  reason: 'check could not run (infrastructure): ' + check + (error ? ': ' + error : '') });

// What the dispatcher does after the script stopped: 'dispatch' a model worker,
// go on because the task is now 'blocked', or 'wait' and retry without one.
export function afterStop(cwd, id, who, result) {
  if (!result.stop) return 'dispatch';
  if (result.stop === 'infrastructure') return 'wait';
  try {
    handoff(cwd, 'block', id, who, { deterministic: true, reason: result.reason + ' (check: ' + result.check + ')',
      commands: [{ command: 'coordination/promote.mjs: ' + result.check, expected: 'pass', observed: result.reason }],
      limitations: ['Nothing was merged and no model promoter was dispatched.'] });
    return 'blocked';
  } catch (e) {
    console.error('Could not record the block for ' + id + ': ' + e.message);
    return 'wait';
  }
}

export async function promote(cwd, task, who, { verify = verifyChecks } = {}) {
  const attempt = task.attempts?.at(-1), review = task.reviews?.at(-1);
  const candidate = attempt?.candidate;
  if (task.status !== 'promoting' || review?.verdict !== 'approve' || review.candidate?.head_sha !== candidate?.head_sha)
    return { done: false, reason: 'no approval of the latest candidate' };
  // The checks and the image come from the dispatcher's own checkout, never the candidate.
  const project = loadProject(cwd);
  if (task.kind === 'code' && !checksRecorded(cwd, review, candidate.head_sha))
    return { done: false, stop: 'unrecorded', check: 'project checks on the reviewed head', reason: 'approval has no passing project-check record' };
  // A runner that throws has judged nothing.
  const run = async (...args) => {
    try { return await verify(...args); }
    catch (e) { return args[1].map(({ id }) => ({ id, passed: false, category: 'infrastructure', error: e.message })); }
  };
  const dir = mkdtempSync(join(tmpdir(), 'factory-promote-'));
  try {
    const repo = join(dir, 'repo');
    git(dir, ['clone', '--quiet', '--no-local', '--no-checkout', cwd, repo]);
    git(repo, ['remote', 'set-url', 'origin', git(cwd, ['remote', 'get-url', 'origin'])]);
    for (const name of ['user.name', 'user.email']) {
      const value = git(cwd, ['config', name], true);
      if (value) git(repo, ['config', name, value]);
    }
    for (let round = 0; round < 3; round++) {
      git(repo, ['fetch', '--quiet', 'origin', 'main']);
      const base = git(repo, ['rev-parse', 'FETCH_HEAD']);
      git(repo, ['fetch', '--quiet', 'origin', candidate.branch]);
      if (git(repo, ['rev-parse', 'FETCH_HEAD']) !== candidate.head_sha) return { done: false, reason: 'candidate branch moved after review' };
      git(repo, ['checkout', '--quiet', '--force', '--detach', base]);
      chmodSync(dir, 0o755); chmodSync(repo, 0o755);
      // Same rule as a Factory run: every test that passes on main must still pass.
      const inventoried = project.checks.filter(c => c.inventory);
      const before = inventoried.length ? await run(repo, inventoried, () => {}) : [];
      const down = before.find(o => !o.passed && o.category === 'infrastructure');
      if (down) return unavailable(down.id, down.error);
      const commits = git(repo, ['rev-list', '--reverse', candidate.base_sha + '..' + candidate.head_sha]).split('\n').filter(Boolean);
      // Without rename detection, so that the old name of a moved file is checked too.
      const fields = git(repo, ['diff', '--name-status', '--no-renames', '-z', candidate.base_sha + '...' + candidate.head_sha]).split('\0');
      const changes = [];
      for (let i = 0; i + 1 < fields.length; i += 2) changes.push({ status: fields[i], path: fields[i + 1] });
      const paths = changes.map(c => c.path);
      if (!commits.length || !paths.length) return { done: false, reason: 'candidate is empty' };
      if (paths.some(p => !inside(p, task.allowed_paths))) return { done: false, reason: 'path outside the task' };
      // The kernel's own rule: the project's allowed and protected prefixes. A
      // protected file passes only when the task names that exact file.
      let guarded = false;
      for (const { status, path } of changes) {
        if (MANUAL.test(path)) return { done: false, reason: 'Protected path: ' + path + ' is never merged by script' };
        if (status !== 'A' && /^tests(\/|$)/i.test(path)) return { done: false, reason: 'Protected path: existing test changed: ' + path };
        try { checkScope([path], project.policy); } catch (e) {
          if (!task.allowed_paths.includes(path)) return { done: false, reason: e.message };
          guarded = true;
        }
      }
      if (guarded && !oracleRecorded(review, candidate))
        return { done: false, reason: 'Protected path: approval records no passing base-oracle run for the reviewed base and head' };
      // The reviewer saw the candidate against its base. If code has moved since,
      // identical files and passing tests do not rule out interference.
      const moved = git(repo, ['diff', '--name-only', candidate.base_sha, base, '--', '.', ':(exclude)coordination/queue.json', ':(exclude)coordination/archive', ':(exclude,glob)**/*.md']);
      if (moved) return { done: false, reason: 'code on main changed since review' };
      if (git(repo, ['cherry-pick', ...commits], true) === null) return { done: false, reason: 'reviewed commits do not apply cleanly' };
      if (git(repo, ['diff', '--quiet', candidate.head_sha, 'HEAD', '--', ...paths], true) === null)
        return { done: false, reason: 'main changed the same files since review' };
      const sha = git(repo, ['rev-parse', 'HEAD']);
      const tools = paths.filter(p => /^docs\/tools\/[A-Za-z0-9._-]+\.mjs$/.test(p) && existsSync(join(repo, p)) && readFileSync(join(repo, p), 'utf8').includes('--self-test'));
      const docker = project.checks.find(c => c.kind === 'docker');
      const checks = [...project.checks, ...(docker ? tools.map((p, i) => ({ id: 'self-test-' + i, kind: 'docker', image: docker.image, argv: ['node', p, '--self-test'], timeoutMs: docker.timeoutMs })) : [])];
      const outcomes = await run(repo, checks, () => {});
      const failed = outcomes.find(o => !o.passed && o.category !== 'infrastructure');
      if (failed) return failedCheck('check did not pass: ' + failed.id, failed.id);
      const unrun = checks.find(c => !outcomes.some(o => o.id === c.id && o.passed));
      if (unrun) return unavailable(unrun.id, outcomes.find(o => o.id === unrun.id)?.error ?? 'missing result');
      for (const earlier of before) {
        const later = outcomes.find(o => o.id === earlier.id);
        if (!earlier.passed || !earlier.tests?.length || missingTests(earlier.tests, later.tests ?? []).length)
          return failedCheck('tests from main did not all pass: ' + earlier.id, earlier.id);
      }
      if (guarded) {
        let oracle, outage;
        const emit = (kind, event) => { if (kind === 'check.result' && event.category === 'infrastructure') outage = event; };
        try { oracle = await baseOracle({ repo, base, head: sha, checks: project.checks, verify, emit }); }
        catch (e) { return unavailable('base-oracle', e.message); }
        if (!oracle.passed) return outage ? unavailable(outage.id, outage.error)
          : failedCheck('base oracle did not pass: ' + oracle.failures[0], 'base-oracle');
      }
      // A check must not have rewritten what is about to be published.
      if (git(repo, ['rev-parse', 'HEAD']) !== sha || git(repo, ['status', '--porcelain'])) return { done: false, reason: 'integration tree changed during checks' };
      if (git(repo, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], true) === null) continue;
      handoff(cwd, 'promote', task.id, who, {
        integrated_sha: sha, integration_base: base, deterministic: true,
        commands: [...checks.map(c => ({ command: c.argv ? c.argv.join(' ') + ' (container, no network)' : c.id, expected: 'pass', observed: 'pass' })),
          ...(guarded ? [{ command: 'docs/tools/base-oracle.mjs (baseOracle) --base ' + base + ' --head ' + sha, expected: 'passed', observed: 'passed' }] : [])],
        limitations: ['Merged by coordination/promote.mjs: reviewed files are byte-identical; no model looked at the integration.'],
      });
      return { done: true, sha };
    }
    return { done: false, reason: 'main kept moving' };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
