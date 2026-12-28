// Base-test oracle for protected changes. Run it from a trusted checkout, never
// from the candidate's own worktree: that would run candidate code on the host.
//   node docs/tools/base-oracle.mjs --base <40-hex> --head <40-hex>
//   node docs/tools/base-oracle.mjs --self-test   (synthetic fixtures; no Docker)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadProject, missingTests, passingTests, removeRunContainers, verifyChecks } from '../../src/kernel.mjs';

const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', env, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

// A clone at sha whose tests/ is exactly the base revision's.
function prepare(repo, sha, base, target) {
  git(repo, 'clone', '--quiet', '--no-local', '--no-checkout', '--', repo, target);
  // A clone need not carry commits that no branch reaches.
  git(target, 'fetch', '--quiet', 'origin', sha, base);
  git(target, 'checkout', '--quiet', '--detach', sha);
  git(target, 'remote', 'remove', 'origin');
  // Also drops case variants such as Tests/, which share a directory on macOS.
  for (const name of readdirSync(target)) if (name.toLowerCase() === 'tests') rmSync(join(target, name), { recursive: true, force: true });
  git(target, 'checkout', base, '--', 'tests');
}

export async function baseOracle({ repo, base, head, checks, verify = verifyChecks, emit = () => {} }) {
  const failures = [];
  const done = () => ({ passed: !failures.length, base, head, failures });
  for (const sha of [base, head]) {
    if (!/^[a-f0-9]{40}$/.test(sha || '')) throw Error('--base and --head must be full commit SHAs');
    git(repo, 'cat-file', '-e', sha + '^{commit}');
  }
  if (!checks?.length) throw Error('No project checks');
  if (!git(repo, 'ls-tree', base, '--', 'tests/').trim()) throw Error('Base has no tests/');
  // Without rename detection a rename is a delete plus an add. Only adds pass.
  const fields = git(repo, 'diff', '--no-renames', '--no-ext-diff', '--name-status', '-z', base, head, '--', 'tests/').split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] !== 'A') failures.push(`existing test changed (${fields[i]}): ${fields[i + 1]}`);
  if (failures.length) return done();

  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'factory-oracle-')));
  const runId = 'oracle-' + temp.slice(-6);
  try {
    const run = async (name, sha, selected) => {
      const root = join(temp, name);
      prepare(repo, sha, base, root);
      return verify(root, selected, emit, undefined, { runId });
    };
    const results = await run('candidate', head, checks);
    // An early exit can pass with tests lost, so compare names against the base.
    const counted = checks.filter(c => c.inventory);
    const baseline = counted.length ? await run('base', base, counted) : [];
    for (const check of checks) {
      const result = results.find(r => r.id === check.id);
      if (!result) failures.push('missing result: ' + check.id);
      else if (result.passed !== true) failures.push('check failed: ' + check.id + (result.error ? ` (${result.error})` : ''));
      if (!check.inventory) continue;
      const before = baseline.find(r => r.id === check.id);
      if (before?.passed !== true || !before.tests?.length) { failures.push('base run unusable: ' + check.id); continue; }
      const lost = missingTests(before.tests, result?.tests || []);
      if (lost.length) failures.push(`missing test results: ${check.id}: ${lost.length}, first: ${lost[0]}`);
    }
  } finally {
    if (checks.some(c => c.kind === 'docker') && verify === verifyChecks) {
      try { removeRunContainers(runId); } catch {}
    }
    rmSync(temp, { recursive: true, force: true });
  }
  return done();
}

async function selfTest() {
  const repo = mkdtempSync(join(tmpdir(), 'factory-oracle-test-'));
  // Host execution is for these fixtures only, which this file wrote itself.
  const verify = async (root, checks) => checks.map(({ id }) => {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], { cwd: root, env: childEnv, encoding: 'utf8' });
    return { id, passed: r.status === 0, tests: passingTests(r.stdout.split('\n')) };
  });
  const write = (path, text) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  const commit = () => {
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', 'x');
    return git(repo, 'rev-parse', 'HEAD').trim();
  };
  const spec = body => `import test from 'node:test';\nimport assert from 'node:assert';\nimport { v } from '../v.mjs';\n${body}\n`;
  try {
    git(repo, 'init', '--quiet');
    write('v.mjs', 'export const v = 1;\n');
    write('tests/a.test.mjs', spec("test('v is one', () => assert.equal(v, 1));"));
    const base = commit();
    const candidate = async change => {
      git(repo, 'checkout', '--quiet', '--detach', base);
      change();
      return baseOracle({ repo, base, head: commit(), checks: [{ id: 'unit', kind: 'docker', inventory: 'tap' }], verify });
    };
    const expect = async (change, pattern) => {
      const result = await candidate(change);
      assert.equal(result.passed, !pattern, result.failures.join('; '));
      if (pattern) assert.match(result.failures.join('; '), pattern);
    };
    await expect(() => write('v.mjs', 'export const v = 1; // same\n'));
    await expect(() => write('tests/a.test.mjs', spec("test('v is one', () => {});")), /existing test changed \(M\)/);
    await expect(() => rmSync(join(repo, 'tests/a.test.mjs')), /existing test changed \(D\)/);
    await expect(() => git(repo, 'mv', 'tests/a.test.mjs', 'tests/b.test.mjs'), /existing test changed \(D\)/);
    // The added test fails; passing shows it is not part of the oracle.
    await expect(() => write('tests/new.test.mjs', spec("test('new', () => assert.fail());")));
    await expect(() => write('v.mjs', 'export const v = 2;\n'), /check failed: unit/);
    await expect(() => write('v.mjs', 'process.exit(0);\nexport const v = 1;\n'), /missing test results/);
    const missing = await baseOracle({ repo, base, head: base, checks: [{ id: 'unit' }], verify: async () => [] });
    assert.deepEqual(missing.failures, ['missing result: unit']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
  console.log('base-oracle self-test passed');
}

async function main() {
  const { values } = parseArgs({ options: { base: { type: 'string' }, head: { type: 'string' }, 'self-test': { type: 'boolean' } } });
  if (values['self-test']) return selfTest();
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const project = loadProject(repo);
  if (project.base === values.head) throw Error('Run from a trusted checkout, not the candidate');
  const tail = [];
  const emit = (kind, event) => { if (kind === 'check.output') { tail.push(event.line); if (tail.length > 40) tail.shift(); } };
  const result = await baseOracle({ repo, base: values.base, head: values.head, checks: project.checks, emit });
  if (!result.passed) { if (tail.length) console.error(tail.join('\n')); process.exitCode = 1; }
  console.log(JSON.stringify(result));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error('base-oracle: ' + error.message); process.exitCode = 1; });
}
