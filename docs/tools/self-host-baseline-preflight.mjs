// Optional developer diagnostic; not a job dispatcher or verifier replacement.
// node --no-warnings docs/tools/self-host-baseline-preflight.mjs --trusted-local \
//   --target /absolute/physical/checkout --commit <40hex> --config-sha256 <64hex> \
//   --image-id sha256:<64hex>
// Use a clean disposable trusted Factory checkout. The original pinned kernel
// runs its frozen check; no image acquisition, native solve, or job reservation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, openSync, readSync, closeSync, fstatSync, realpathSync, lstatSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync, existsSync, unlinkSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const IMAGE = 'factory-verify:node24.11.0-age1.2.1';
const ID = 'baseline-tests';
const HASH = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const MAX_CONFIG = 64 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fields = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const safeTarget = value => typeof value === 'string' && value.length <= 2048 && isAbsolute(value) &&
  resolve(value) === value && !/[\x00-\x1f\x7f,"\\]/.test(value);

const reports = (category, observed = null, before = null, after = null) => ({
  schema: 1, status: category === 'baseline_passed' ? 'passed' : 'blocked', category,
  diagnostic_only: true, dispatch_authorized: false,
  observed_check_passed: observed, image_before_matches: before, image_after_matches: after,
  limitations: [
    'Uses the trusted operator-configured Docker daemon; not host attestation.',
    'Image tag identity sampled before and after is not immutable attestation.',
    'Requires an isolated, unchanged checkout; not a concurrent mutation guard.',
    'Does not authorize a runtime job, candidate promotion or oracle change.'
  ]
});

export function parseArgs(args) {
  if (!Array.isArray(args) || args.length !== 9) return null;
  const output = {};
  const names = new Map([['--target', 'target'], ['--commit', 'commit'], ['--config-sha256', 'configSha256'], ['--image-id', 'imageId']]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--trusted-local' && !output.trustedLocal) output.trustedLocal = true;
    else {
      const key = names.get(arg);
      if (!key || Object.hasOwn(output, key) || i + 1 >= args.length) return null;
      output[key] = args[++i];
    }
  }
  return output;
}

function validOptions(opts) {
  return fields(opts, ['trustedLocal', 'target', 'commit', 'configSha256', 'imageId']) &&
    opts.trustedLocal === true && safeTarget(opts.target) &&
    typeof opts.commit === 'string' && opts.commit.length === 40 && COMMIT.test(opts.commit) &&
    typeof opts.configSha256 === 'string' && opts.configSha256.length === 64 && HASH.test(opts.configSha256) &&
    typeof opts.imageId === 'string' && opts.imageId.length === 71 && IMAGE_ID.test(opts.imageId);
}

function git(root, args) {
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].filter(k => process.env[k] !== undefined)
    .map(k => [k, process.env[k]]));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' });
  const result = spawnSync('git', ['-C', root, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false', ...args], { env, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) throw Error('git_failed');
  return result.stdout;
}

const MAX_BLOB = 64 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
const frames = bytes => {
  if (!bytes.length) return [];
  const text = decoder.decode(bytes);
  if (!text.endsWith('\0')) throw Error('invalid_git_output');
  return text.slice(0, -1).split('\0');
};
const safeRelative = path => typeof path === 'string' && !isAbsolute(path) &&
  !/[\x00-\x1f\x7f\\]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');

function treeEntries(target, commit) {
  const entries = new Map();
  for (const record of frames(git(target, ['ls-tree', '-r', '--full-tree', '-z', commit]))) {
    const parsed = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(record);
    // Fail closed on nonregular representations (symlinks, submodules, etc.),
    // non-UTF8 paths or unexpected Git object format.
    if (!parsed || !safeRelative(parsed[3]) || entries.has(parsed[3])) throw Error('unsupported_tree');
    entries.set(parsed[3], { mode: parsed[1], oid: parsed[2] });
  }
  return entries;
}

function exactIndex(target, tree) {
  const records = frames(git(target, ['ls-files', '-v', '--stage', '-z']));
  if (records.length !== tree.size) return false;
  const seen = new Set();
  for (const record of records) {
    // H means a normal stage-0 tracked entry, not skip-worktree or assume-unchanged.
    const parsed = /^H (100644|100755) ([a-f0-9]{40}) 0\t(.+)$/.exec(record);
    if (!parsed || !safeRelative(parsed[3]) || seen.has(parsed[3])) return false;
    const entry = tree.get(parsed[3]);
    if (!entry || entry.mode !== parsed[1] || entry.oid !== parsed[2]) return false;
    seen.add(parsed[3]);
  }
  // No exclusion options: ordinary untracked and ignored files are both detected.
  // These listing commands never ask Git to run local clean/process filters.
  return git(target, ['ls-files', '--others', '-z']).length === 0;
}

function exactPhysicalBlob(target, path, entry, remaining) {
  const full = join(target, path);
  if (realpathSync(full) !== full) return null; // no symlinked file or ancestor
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > Math.min(MAX_BLOB, remaining) || (stat.mode & 0o7000) !== 0 ||
      (entry.mode === '100755' ? !(stat.mode & 0o100) : (stat.mode & 0o111) !== 0)) return null;
    const capture = path === '.factory/project.json';
    if (capture && stat.size > MAX_CONFIG) return null;
    const saved = capture ? Buffer.alloc(stat.size) : null;
    // Git SHA-1 blob framing over raw physical bytes, WITHOUT attributes, clean
    // filters, text normalization, stat cache, or a Git hash-object invocation.
    const hash = createHash('sha1').update('blob ' + stat.size + '\0');
    const chunk = Buffer.alloc(64 * 1024);
    let used = 0;
    while (used < stat.size) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, stat.size - used), null);
      if (!count) return null;
      hash.update(chunk.subarray(0, count));
      if (saved) chunk.copy(saved, used, 0, count);
      used += count;
    }
    if (readSync(fd, chunk, 0, 1, null) !== 0 || fstatSync(fd).size !== stat.size ||
        hash.digest('hex') !== entry.oid) return null;
    return { size: used, saved };
  } finally { closeSync(fd); }
}

// Only read the explicitly trusted physical repository, never a candidate-supplied
// config path. Verify every tracked raw file against the pinned tree and every
// index entry against that tree; do NOT use git status/diff (filters/stat cache).
export function inspectTarget(target) {
  if (!safeTarget(target)) throw Error('unsafe_target');
  if (realpathSync(target) !== target || !lstatSync(target).isDirectory() ||
      git(target, ['rev-parse', '--show-toplevel']).toString().trimEnd() !== target) throw Error('unsafe_target');
  const commit = git(target, ['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim();
  if (commit.length !== 40 || !COMMIT.test(commit)) throw Error('unsupported_commit');
  const tree = treeEntries(target, commit);
  if (!tree.has('.factory/project.json') || !tree.has('src/kernel.mjs') ||
      !exactIndex(target, tree)) return { commit, clean: false };
  let remaining = MAX_TOTAL, config = null;
  for (const [path, entry] of tree) {
    let physical;
    try { physical = exactPhysicalBlob(target, path, entry, remaining); } catch { return { commit, clean: false }; }
    if (!physical) return { commit, clean: false };
    remaining -= physical.size;
    if (path === '.factory/project.json') config = physical.saved;
  }
  return { commit, clean: true, config, configPinned: Buffer.isBuffer(config), kernelPinned: true };
}

// Fail closed to the current self-host stock image and exact check contract.
// A separately authorized oracle environment/config revision may need a reviewed
// adaptation here; a caller-supplied hash alone is never a check-shape waiver.
function baseline(config) {
  try {
    const raw = JSON.parse(config.toString('utf8'));
    if (!fields(raw, ['name', 'policy', 'checks']) || raw.name !== 'Factory self-host' ||
      !fields(raw.policy, ['allow', 'deny']) || !Array.isArray(raw.policy.allow) || !Array.isArray(raw.policy.deny) ||
      !Array.isArray(raw.checks) || raw.checks.length !== 1) return null;
    const check = raw.checks[0];
    if (!fields(check, ['id', 'kind', 'image', 'argv', 'inventory', 'timeoutMs']) ||
      check.id !== ID || check.kind !== 'docker' || check.image !== IMAGE || check.timeoutMs !== 120000 ||
      check.inventory !== 'tap' || !Array.isArray(check.argv) || check.argv.join(' ') !== 'node --test --test-reporter=tap') return null;
    return check;
  } catch { return null; }
}

function imageId() {
  const result = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', IMAGE],
    { encoding: 'utf8', timeout: 15_000, maxBuffer: 4096 });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
  const id = result.stdout.trim();
  return IMAGE_ID.test(id) ? id : null;
}

async function runPinnedChecks(target, check) {
  // Load only after exact checkout and original config were verified.
  const kernel = await import(pathToFileURL(join(target, 'src/kernel.mjs')).href);
  if (typeof kernel.verifyChecks !== 'function') return null;
  // The callback deliberately neither retains nor emits raw check payloads.
  return kernel.verifyChecks(target, [check], () => {});
}

function targetStatus(opts, snapshot) {
  if (snapshot?.commit !== opts.commit) return 'commit_mismatch';
  if (snapshot.clean !== true) return 'target_dirty';
  if (snapshot.configPinned !== true || !Buffer.isBuffer(snapshot.config) ||
      sha256(snapshot.config) !== opts.configSha256) return 'config_mismatch';
  if (snapshot.kernelPinned !== true) return 'kernel_mismatch';
  return baseline(snapshot.config) ? null : 'unexpected_check';
}

export async function preflight(opts, deps = { inspectTarget, imageId, runPinnedChecks }) {
  if (!validOptions(opts)) return reports('invalid_arguments');
  let initial;
  try { initial = deps.inspectTarget(opts.target); } catch { return reports('target_unavailable'); }
  const issue = targetStatus(opts, initial);
  if (issue) return reports(issue);
  let first;
  try { first = deps.imageId(); } catch { return reports('image_unavailable'); }
  if (typeof first !== 'string' || first.length !== 71 || !IMAGE_ID.test(first)) return reports('image_unavailable');
  if (first !== opts.imageId) return reports('image_mismatch', null, false);
  let observed = null, category = 'check_unknown';
  try {
    const outcome = await deps.runPinnedChecks(opts.target, baseline(initial.config));
    if (Array.isArray(outcome) && outcome.length === 1 && outcome[0]?.id === ID && typeof outcome[0].passed === 'boolean') {
      observed = outcome[0].passed;
      category = !observed ? 'baseline_failed' : outcome[0].error == null ? 'baseline_passed' : 'check_unknown';
    }
  } catch { category = 'check_threw'; }
  // Even a failed or throwing verifier gets a second image identity sample.
  let second;
  try { second = deps.imageId(); } catch {}
  if (typeof second !== 'string' || second.length !== 71 || !IMAGE_ID.test(second)) return reports('image_after_unavailable', observed, true);
  if (second !== first) return reports('image_changed', observed, true, false);
  try {
    if (targetStatus(opts, deps.inspectTarget(opts.target))) return reports('target_changed', observed, true, true);
  } catch { return reports('target_changed', observed, true, true); }
  return reports(category, observed, true, true);
}

// Actual disposable Git fixture; image/check stubs only. The controlled local
// filter is invoked explicitly to establish the regression, NEVER by preflight.
async function realGitSelfTest(data, image) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-baseline-')));
  const source = join(root, 'src/adapters.mjs');
  const original = 'import x from "fixture";\n';
  try {
    git(root, ['init', '--quiet', '--object-format=sha1']);
    mkdirSync(join(root, '.factory')); mkdirSync(join(root, 'src'));
    writeFileSync(join(root, '.factory/project.json'), data);
    writeFileSync(join(root, 'src/kernel.mjs'), 'export const fixture = true;\n');
    writeFileSync(source, original);
    writeFileSync(join(root, '.gitignore'), 'ignored\n');
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid.example', 'commit', '--quiet', '-m', 'fixture']);
    const commit = git(root, ['rev-parse', 'HEAD']).toString().trim();
    const opts = { trustedLocal: true, target: root, commit, configSha256: sha256(data), imageId: image };
    let checkerCalls = 0, imageCalls = 0;
    const deps = {
      inspectTarget,
      imageId: () => { imageCalls++; return image; },
      runPinnedChecks: () => { checkerCalls++; return [{ id: ID, passed: true }]; }
    };
    async function expect(category, checkCount, probeCount) {
      checkerCalls = 0; imageCalls = 0;
      const result = await preflight(opts, deps);
      assert.equal(result.category, category);
      assert.equal(checkerCalls, checkCount);
      assert.equal(imageCalls, probeCount);
    }
    let cases = 0;
    await expect('baseline_passed', 1, 2); cases++;
    git(root, ['update-index', '--assume-unchanged', 'src/adapters.mjs']);
    await expect('target_dirty', 0, 0); cases++;
    git(root, ['update-index', '--no-assume-unchanged', 'src/adapters.mjs']);
    git(root, ['update-index', '--skip-worktree', 'src/adapters.mjs']);
    await expect('target_dirty', 0, 0); cases++;
    git(root, ['update-index', '--no-skip-worktree', 'src/adapters.mjs']);
    writeFileSync(join(root, 'ignored'), 'fixture');
    await expect('target_dirty', 0, 0); cases++;
    unlinkSync(join(root, 'ignored'));
    writeFileSync(join(root, 'untracked'), 'fixture');
    await expect('target_dirty', 0, 0); cases++;
    unlinkSync(join(root, 'untracked'));
    chmodSync(source, 0o755);
    await expect('target_dirty', 0, 0); cases++;
    chmodSync(source, 0o644);
    unlinkSync(source); symlinkSync('kernel.mjs', source);
    await expect('target_dirty', 0, 0); cases++;
    unlinkSync(source); writeFileSync(source, original);
    writeFileSync(source, 'I' + original.slice(1));
    git(root, ['add', 'src/adapters.mjs']);
    await expect('target_dirty', 0, 0); cases++;
    git(root, ['reset', '--quiet', 'HEAD', '--', 'src/adapters.mjs']);
    writeFileSync(source, original);
    git(root, ['config', 'core.trustctime', 'false']);
    // Cache a known whole-second mtime older than the index, then modify one
    // byte with same size and restore exactly that mtime.
    const past = new Date('2020-01-01T00:00:00.000Z');
    utimesSync(source, past, past);
    git(root, ['update-index', '--refresh']);
    writeFileSync(source, 'I' + original.slice(1)); utimesSync(source, past, past);
    assert.equal(git(root, ['status', '--porcelain=v1']).length, 0);
    await expect('target_dirty', 0, 0); cases++;
    writeFileSync(source, original);
    git(root, ['update-index', '--refresh']);
    git(root, ['config', '--unset', 'core.trustctime']);
    // Normalize uppercase Import only in a controlled fixture clean filter.
    const script = join(root, '.git/filter.cjs'), marker = join(root, '.git/filter-called');
    writeFileSync(script, 'const fs=require("node:fs"); fs.writeFileSync(' + JSON.stringify(marker) +
      ',"called"); process.stdout.write(fs.readFileSync(0,"utf8").replace(/^Import/,"import"));');
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    git(root, ['config', 'filter.fixture.clean', quote(process.execPath) + ' ' + quote(script)]);
    writeFileSync(join(root, '.git/info/attributes'), 'src/adapters.mjs filter=fixture\n');
    writeFileSync(source, 'I' + original.slice(1));
    git(root, ['update-index', '--refresh']);
    const normalized = git(root, ['hash-object', '--path=src/adapters.mjs', source]).toString().trim();
    const pinned = git(root, ['rev-parse', 'HEAD:src/adapters.mjs']).toString().trim();
    const raw = git(root, ['hash-object', '--no-filters', source]).toString().trim();
    assert.equal(normalized, pinned); assert.notEqual(raw, pinned);
    assert.equal(git(root, ['status', '--porcelain=v1']).length, 0);
    assert.equal(existsSync(marker), true); unlinkSync(marker);
    await expect('target_dirty', 0, 0);
    assert.equal(existsSync(marker), false); cases++;
    // Correct physical bytes should still pass without running the filter.
    writeFileSync(source, original);
    await expect('baseline_passed', 1, 2);
    assert.equal(existsSync(marker), false); cases++;
    return cases;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function selfTest() {
  const commit = '1'.repeat(40), image = 'sha256:' + '2'.repeat(64), other = 'sha256:' + '3'.repeat(64);
  const data = Buffer.from(JSON.stringify({ name: 'Factory self-host', policy: { allow: ['docs'], deny: ['tests'] },
    checks: [{ id: ID, kind: 'docker', image: IMAGE, argv: ['node', '--test', '--test-reporter=tap'], inventory: 'tap', timeoutMs: 120000 }] }));
  const opts = { trustedLocal: true, target: '/trusted/disposable', commit, configSha256: sha256(data), imageId: image };
  const target = { commit, clean: true, config: data, configPinned: true, kernelPinned: true };
  const marker = 'PRIVATE_MARKER_DO_NOT_EMIT';
  let cases = 0;
  async function expect(category, patch = {}, config = {}, observed = null, calls = 0, images = undefined) {
    let invoked = 0, probes = 0, inspections = 0;
    const deps = {
      inspectTarget: () => { inspections++; if (config.targetThrows) throw Error(marker); return config.afterTarget && inspections > 1 ? config.afterTarget : { ...target, ...config.target }; },
      imageId: () => { probes++; if (config.imageThrows) throw Error(marker); return (config.images || [image, image])[probes - 1]; },
      runPinnedChecks: async (_root, check) => {
        invoked++; assert.equal(check.image, IMAGE); assert.deepEqual(check.argv, ['node', '--test', '--test-reporter=tap']);
        if (config.throws) throw Error(marker);
        return Object.hasOwn(config, 'outcome') ? config.outcome : [{ id: ID, passed: true }];
      }
    };
    const result = await preflight({ ...opts, ...patch }, deps);
    assert.equal(result.category, category); assert.equal(result.status, category === 'baseline_passed' ? 'passed' : 'blocked');
    assert.equal(result.observed_check_passed, observed); assert.equal(result.dispatch_authorized, false);
    assert.equal(invoked, calls); if (images !== undefined) assert.equal(probes, images);
    assert.equal(JSON.stringify(result).includes(marker), false); cases++;
  }
  assert.deepEqual(parseArgs(['--trusted-local', '--target', opts.target, '--commit', commit, '--config-sha256', opts.configSha256, '--image-id', image]), opts);
  assert.equal(parseArgs(['--target', marker]), null); cases += 2;
  await expect('invalid_arguments', { commit: undefined });
  await expect('invalid_arguments', { configSha256: '' });
  await expect('invalid_arguments', { imageId: 'latest' });
  await expect('invalid_arguments', { trustedLocal: false });
  await expect('invalid_arguments', { commit: commit + '\n' });
  await expect('invalid_arguments', { configSha256: opts.configSha256 + '\n' });
  await expect('invalid_arguments', { imageId: image + '\n' });
  await expect('invalid_arguments', { target: '/tmp/bad,readonly=false' });
  await expect('invalid_arguments', { target: '/tmp/../trusted' });
  await expect('target_unavailable', {}, { targetThrows: true });
  await expect('commit_mismatch', {}, { target: { commit: '4'.repeat(40) } });
  await expect('target_dirty', {}, { target: { clean: false } });
  await expect('config_mismatch', { configSha256: '5'.repeat(64) });
  await expect('config_mismatch', {}, { target: { configPinned: false } });
  await expect('kernel_mismatch', {}, { target: { kernelPinned: false } });
  const bad = Buffer.from(data.toString().replace('factory-verify:node24.11.0-age1.2.1', '--host'));
  await expect('unexpected_check', { configSha256: sha256(bad) }, { target: { config: bad } });
  const extra = Buffer.from(data.toString().replace('"timeoutMs":120000', '"timeoutMs":120000,"extra":true'));
  await expect('unexpected_check', { configSha256: sha256(extra) }, { target: { config: extra } });
  await expect('image_unavailable', {}, { images: [null] }, null, 0, 1);
  await expect('image_unavailable', {}, { imageThrows: true }, null, 0, 1);
  await expect('image_mismatch', {}, { images: [other] }, null, 0, 1);
  await expect('image_changed', {}, { images: [image, other] }, true, 1, 2);
  await expect('image_after_unavailable', {}, { images: [image, null] }, true, 1, 2);
  await expect('baseline_failed', {}, { outcome: [{ id: ID, passed: false, error: marker }] }, false, 1, 2);
  await expect('check_unknown', {}, { outcome: [{ id: ID, passed: 'true' }] }, null, 1, 2);
  await expect('check_unknown', {}, { outcome: [{ id: marker, passed: true }] }, null, 1, 2);
  await expect('check_unknown', {}, { outcome: [{ id: ID, passed: true, error: marker }] }, true, 1, 2);
  await expect('check_threw', {}, { throws: true }, null, 1, 2);
  await expect('target_changed', {}, { afterTarget: { ...target, clean: false } }, true, 1, 2);
  await expect('baseline_passed', {}, {}, true, 1, 2);
  const real_git_cases = await realGitSelfTest(data, image);
  console.log(JSON.stringify({ self_test: 'passed', cases, real_git_cases, docker_calls: 0, diagnostic_only: true }));
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--self-test') {
    try { await selfTest(); } catch { console.log('{"self_test":"failed"}'); process.exitCode = 1; }
    return;
  }
  let result;
  try { result = await preflight(parseArgs(process.argv.slice(2))); }
  catch { result = reports('diagnostic_failed'); }
  console.log(JSON.stringify(result));
  process.exitCode = result.status === 'passed' ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
