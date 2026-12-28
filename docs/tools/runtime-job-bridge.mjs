import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const factory = fileURLToPath(new URL('../../', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = (value, size) => typeof value === 'string' && value.length === size && /^[a-f0-9]+$/.test(value);
const alias = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(value);
const fields = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

const GIT_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG'];
const CHILD_IDENTITY_KEYS = ['USER', 'LOGNAME'];
const CHILD_FACTORY_KEYS = ['FACTORY_CLAUDE_REAL_BIN', 'FACTORY_CLAUDE_BIN'];
export const CREDENTIAL_OVERRIDE_KEYS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'
];

class Rejected extends Error {}
function need(condition, reason) {
  if (!condition) throw new Rejected(reason);
}
function file(path, limit, privateFile = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    need(stat.isFile() && stat.size <= limit, 'invalid_file');
    if (privateFile) need(stat.uid === process.getuid() && (stat.mode & 0o077) === 0, 'private_file_required');
    const buffer = Buffer.alloc(limit + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = readSync(fd, buffer, count, buffer.length - count, null);
      if (read === 0) break;
      count += read;
    }
    need(count <= limit, 'invalid_file');
    return buffer.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}
function object(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw new Rejected('invalid_json'); }
}
function inside(root, target) {
  const path = relative(root, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
}
export function gitEnv(source = process.env) {
  return Object.fromEntries(GIT_ENV_KEYS.filter(key => source[key] !== undefined)
    .map(key => [key, source[key]]));
}
export function childEnv(source = process.env) {
  const env = Object.fromEntries([...GIT_ENV_KEYS, ...CHILD_IDENTITY_KEYS, ...CHILD_FACTORY_KEYS]
    .filter(key => source[key] !== undefined)
    .map(key => [key, source[key]]));
  for (const key of CREDENTIAL_OVERRIDE_KEYS) delete env[key];
  return env;
}
export function claudeChildEnv(source = process.env) {
  need(source.FACTORY_CLAUDE_PLAN_ONLY === '1', 'plan_only_required');
  const env = childEnv(source);
  env.FACTORY_CLAUDE_PLAN_ONLY = '1';
  env.FACTORY_TRUST_NATIVE = '1';
  return env;
}
function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', ...args], {
    cwd, env: gitEnv(), encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024
  });
  need(result.status === 0, 'git_preflight_failed');
  return result.stdout;
}
function save(path, value) {
  const temporary = path + '.new';
  writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
}
function rejectDuplicate(path, id) {
  try {
    const result = object(file(path, 4096, true));
    if (result.jobId === id && /^(verified|failed|cancelled)$/.test(result.status)) {
      return { jobId: id, status: 'rejected', category: 'duplicate_job' };
    }
  } catch {}
  return { jobId: id, status: 'rejected', category: 'interrupted_or_running' };
}

function run(descriptorPath, registryPath, statePath) {
  const raw = file(descriptorPath, 8192);
  const job = object(raw);
  need(fields(job, ['version', 'id', 'project', 'commit', 'recipe', 'context', 'timeout', 'adapter', 'expiresAt']) &&
    job.version === 1 && alias(job.id) && alias(job.project) && alias(job.recipe) && hex(job.commit, 40) &&
    ['minimal', 'graph', 'focused'].includes(job.context) && ['mock', 'claude'].includes(job.adapter) &&
    Number.isInteger(job.timeout) && job.timeout >= 1 && job.timeout <= 600, 'invalid_descriptor');
  const expiry = new Date(job.expiresAt);
  need(typeof job.expiresAt === 'string' && Number.isFinite(+expiry) &&
    expiry.toISOString() === job.expiresAt && +expiry > Date.now(), 'stale_descriptor');

  const registry = object(file(registryPath, 131072, true));
  const approved = Object.hasOwn(registry.jobs ?? {}, job.id) && registry.jobs[job.id];
  need(fields(approved, ['sha256', 'cancelled']) && approved.sha256 === sha(raw) &&
    typeof approved.cancelled === 'boolean', 'job_not_approved');
  const project = Object.hasOwn(registry.projects ?? {}, job.project) && registry.projects[job.project];
  need(fields(project, ['repo', 'config', 'configSha256', 'recipes']) && typeof project.repo === 'string' &&
    typeof project.config === 'string' && isAbsolute(project.repo) && isAbsolute(project.config) &&
    hex(project.configSha256, 64), 'unregistered_project');
  const recipe = Object.hasOwn(project.recipes ?? {}, job.recipe) && project.recipes[job.recipe];
  need(fields(recipe, ['prompt', 'adapter', 'context', 'maxTimeout']) && typeof recipe.prompt === 'string' &&
    recipe.prompt.length > 0 && recipe.prompt.length <= 4096 && recipe.adapter === job.adapter &&
    recipe.context === job.context && Number.isInteger(recipe.maxTimeout) &&
    job.timeout <= recipe.maxTimeout, 'recipe_not_approved');

  const state = realpathSync(statePath);
  const stateStat = lstatSync(statePath);
  need(stateStat.isDirectory() && stateStat.uid === process.getuid() && (stateStat.mode & 0o077) === 0,
    'private_state_required');
  const repo = realpathSync(project.repo);
  const factoryRoot = realpathSync(factory);
  const registryFile = realpathSync(registryPath);
  need(![repo, factoryRoot].some(root => inside(root, state) || inside(root, registryFile)),
    'private_paths_required');
  const config = file(project.config, 131072);
  need(sha(config) === project.configSha256, 'config_pin_mismatch');
  need(git(repo, 'rev-parse', '--show-toplevel').trim() === repo &&
    git(repo, 'rev-parse', 'HEAD').trim() === job.commit &&
    git(repo, 'status', '--porcelain', '--untracked-files=all') === '', 'target_not_at_clean_pin');

  if (job.adapter === 'claude' && !approved.cancelled) {
    need(process.platform === 'darwin' && process.env.FACTORY_EXECUTION_HOST === 'owner_laptop' &&
      process.env.FACTORY_TRUST_NATIVE === '1' && process.env.FACTORY_CLAUDE_PLAN_ONLY === '1',
    'native_execution_not_approved');
    const wrapper = join(factory, 'coordination', 'claude-subscription.mjs');
    const env = claudeChildEnv(process.env);
    const check = spawnSync(process.execPath, [wrapper, '--check'], { env, timeout: 35000, maxBuffer: 1024 * 1024 });
    need(check.status === 0, 'plan_preflight_failed');
  }

  const root = join(state, job.id);
  const receipt = join(root, 'receipt.json');
  try { mkdirSync(root, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') return rejectDuplicate(receipt, job.id);
    throw error;
  }

  const runEnv = job.adapter === 'claude' ? claudeChildEnv(process.env) : childEnv(process.env);
  let output = { jobId: job.id, status: 'failed', category: 'local_execution_failed' };
  try {
    if (approved.cancelled) {
      output = { jobId: job.id, status: 'cancelled', category: 'cancelled_before_start' };
      return output;
    }
    const checkout = join(root, 'target');
    git(root, 'clone', '--no-local', '--no-checkout', '--', repo, checkout);
    git(checkout, 'checkout', '--detach', job.commit);
    need(git(checkout, 'rev-parse', 'HEAD').trim() === job.commit, 'checkout_pin_mismatch');
    const configPath = join(root, 'project.json');
    writeFileSync(configPath, config, { flag: 'wx', mode: 0o600 });
    if (job.adapter === 'claude') {
      const wrapper = join(root, 'claude-subscription.mjs');
      writeFileSync(wrapper, file(join(factory, 'coordination', 'claude-subscription.mjs'), 131072),
        { flag: 'wx', mode: 0o700 });
      runEnv.FACTORY_CLAUDE_BIN = wrapper;
    }
    const data = join(root, 'data');
    // The existing kernel permits its mock solver only through the built-in demo fixture.
    const cli = join(factory, 'src', 'cli.mjs');
    const args = job.adapter === 'mock' ? [cli, 'demo', '--data', data] :
      [cli, 'run', '--repo', checkout, '--config', configPath, '--data', data, '--adapter', 'claude',
        '--model', 'sonnet', '--context', job.context, '--timeout', String(job.timeout), '--prompt=' + recipe.prompt];
    const result = spawnSync(process.execPath, args, { env: runEnv, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    writeFileSync(join(root, 'cli-result.json'), result.stdout ?? '', { flag: 'wx', mode: 0o600 });
    writeFileSync(join(root, 'cli-stderr.log'), result.stderr ?? '', { flag: 'wx', mode: 0o600 });
    if (result.status === 0 && !result.error) {
      const report = object(Buffer.from(result.stdout));
      const artifact = report.result;
      need(report.status === 'verified' && hex(artifact?.base, 40) &&
        (job.adapter === 'mock' ? report.spec?.adapter === 'mock' : artifact.base === job.commit) &&
        Array.isArray(artifact.checks) &&
        artifact.checks.length > 0 && artifact.checks.every(check => check.passed === true) &&
        typeof artifact.patch === 'string' && inside(data, realpathSync(artifact.patch)) &&
        basename(artifact.patch) === 'candidate.patch' && hex(artifact.sha256, 64) &&
        sha(file(artifact.patch, 4 * 1024 * 1024)) === artifact.sha256, 'invalid_verified_result');
      output = { jobId: job.id, status: 'verified', category: job.adapter === 'mock' ? 'verified_mock_patch' : 'verified_patch',
        patchDigest: artifact.sha256, artifact: 'job:' + job.id + '/candidate' };
    } else {
      output = { jobId: job.id, status: 'failed', category: 'factory_run_failed' };
    }
    return output;
  } finally {
    save(receipt, output);
  }
}

function mockClaudeRequiresUser() {
  return `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ -z "$USER" ]; then exit 1; fi
  printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"pro"}'
  exit 0
fi
exit 1
`;
}

function selfTest() {
  const results = [];
  const check = (name, fn) => { fn(); results.push(name); };
  const wrapper = join(factory, 'coordination', 'claude-subscription.mjs');
  const baseSource = {
    PATH: process.env.PATH,
    HOME: process.env.HOME ?? '/tmp',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: process.env.LANG ?? 'C',
    USER: 'bridge-fixture-user',
    FACTORY_CLAUDE_PLAN_ONLY: '1',
    FACTORY_TRUST_NATIVE: '1'
  };
  const scratch = mkdtempSync(join(tmpdir(), 'runtime-bridge-self-test-'));
  const fake = join(scratch, 'mock-claude');
  try {
    const probe = join(scratch, 'exec-probe');
    writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    if (spawnSync(probe).status !== 0) {
      console.error('runtime-job-bridge self-test not run; missing prerequisite: executable temp directory (set TMPDIR to a writable directory that is not mounted noexec)');
      process.exitCode = 1;
      return;
    }
    writeFileSync(fake, mockClaudeRequiresUser(), { mode: 0o700 });
    check('childEnv omits credential overrides', () => {
      const env = childEnv({ ...baseSource, ANTHROPIC_API_KEY: 'must-not-appear', CLAUDE_CODE_OAUTH_TOKEN: 'x' });
      for (const key of CREDENTIAL_OVERRIDE_KEYS) assert.equal(env[key], undefined);
      assert.equal(env.USER, 'bridge-fixture-user');
    });
    check('claudeChildEnv requires plan-only in operator process', () => {
      assert.throws(() => claudeChildEnv({ ...baseSource, FACTORY_CLAUDE_PLAN_ONLY: undefined }),
        error => error instanceof Rejected && error.message === 'plan_only_required');
    });
    check('wrapper --check fails without USER under bridge child env', () => {
      const env = claudeChildEnv({ ...baseSource, FACTORY_CLAUDE_REAL_BIN: fake });
      delete env.USER;
      delete env.LOGNAME;
      const run = spawnSync(process.execPath, [wrapper, '--check'], { env, encoding: 'utf8' });
      assert.notEqual(run.status, 0);
    });
    check('wrapper --check passes with USER and synthetic claude', () => {
      const env = claudeChildEnv({ ...baseSource, FACTORY_CLAUDE_REAL_BIN: fake });
      const run = spawnSync(process.execPath, [wrapper, '--check'], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      const status = JSON.parse(run.stdout);
      assert.equal(status.ready, true);
    });
    check('gitEnv stays minimal for git subprocesses', () => {
      const env = gitEnv(baseSource);
      assert.equal(env.USER, undefined);
      assert.equal(env.PATH, baseSource.PATH);
    });
    console.log(JSON.stringify({ passed: results.length, checks: results }));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  if (process.argv.includes('--self-test')) {
    selfTest();
  } else {
    const args = process.argv.slice(2);
    need(args.length === 3, 'expected_descriptor_registry_state');
    const receipt = run(...args.map(path => resolve(path)));
    console.log(JSON.stringify(receipt));
    if (receipt.status !== 'verified' && receipt.status !== 'cancelled') process.exitCode = 1;
  }
} catch (error) {
  if (process.argv.includes('--self-test')) throw error;
  console.log(JSON.stringify({ status: 'rejected', category: error instanceof Rejected ? error.message : 'local_preflight_failed' }));
  process.exitCode = 1;
}