// Local mock-only regression for selection → bridge → public receipt.
// Run: node docs/tools/runtime-bridge-smoke.mjs
// No real inbox, provider, network, publication or user registry is used.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tools = dirname(fileURLToPath(import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value) + '\n');
const privateWrite = (path, bytes) => writeFileSync(path, bytes, { mode: 0o600 });
const oid = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const id = 'synthetic-smoke';
let stage = 'fixture', passed = 0, bridgeCalls = 0, root;
const check = (name, fn) => { stage = name; fn(); passed++; };

function run() {
  assert.equal(process.argv.slice(2).length, 0);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-runtime-smoke-')));
  const home = join(root, 'home'), inbox = join(root, 'inbox'), target = join(root, 'target');
  const privateRoot = join(root, 'private'), state = join(privateRoot, 'state');
  const reserve = join(privateRoot, 'reserved-state'), empty = join(privateRoot, 'empty-state');
  for (const path of [home, inbox, target, privateRoot, state, reserve, empty]) mkdirSync(path, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: root, LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  // The helpers strip inherited environment settings. Supply a disposable
  // HOME as well, with only local file transport allowed by its Git config.
  privateWrite(join(home, '.gitconfig'), Buffer.from('[protocol]\n\tallow = never\n[protocol "file"]\n\tallow = always\n[core]\n\thooksPath = /dev/null\n'));
  function exec(command, args, cwd, timeout = 10000) {
    const r = spawnSync(command, args, { cwd, env, timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
    assert.ok(!r.error && r.signal === null && Number.isInteger(r.status));
    return r;
  }
  const git = (cwd, ...args) => {
    const r = exec('git', args, cwd);
    assert.equal(r.status, 0);
    return r.stdout;
  };
  const helper = (name, args, status) => {
    const r = exec(process.execPath, [join(tools, name), ...args], root, 45000);
    assert.equal(r.status, status);
    return { value: JSON.parse(r.stdout.toString('utf8')), bytes: r.stdout };
  };
  const commit = repo => {
    git(repo, 'add', '.');
    git(repo, '-c', 'user.name=Factory Smoke', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'Synthetic fixture');
    const pin = git(repo, 'rev-parse', 'HEAD').toString().trim();
    assert.match(pin, oid);
    assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all').length, 0);
    return pin;
  };
  for (const repo of [inbox, target]) git(repo, 'init', '-q', '--object-format=sha1', '--initial-branch=main', '--template=');
  writeFileSync(join(target, 'answer.txt'), '0\n');
  const targetPin = commit(target);
  const descriptor = { version: 1, id, project: 'synthetic', commit: targetPin,
    recipe: 'demo', context: 'minimal', timeout: 30, adapter: 'mock',
    expiresAt: new Date(Date.now() + 3600000).toISOString() };
  const raw = json(descriptor);
  const inboxPath = 'coordination/runtime/inbox';
  mkdirSync(join(inbox, inboxPath), { recursive: true });
  writeFileSync(join(inbox, inboxPath, 'smoke.json'), raw, { mode: 0o644 });
  const pin = commit(inbox);
  const blob = git(inbox, 'rev-parse', pin + ':' + inboxPath + '/smoke.json').toString().trim();
  assert.match(blob, oid);
  const configPath = join(privateRoot, 'project.json');
  const config = json({ name: 'Synthetic demo only', policy: { allow: ['answer.txt'] },
    checks: [{ id: 'answer', kind: 'fileEquals', path: 'answer.txt', equals: '42\n' }] });
  privateWrite(configPath, config);
  const registryPath = join(privateRoot, 'registry.json');
  const registry = { jobs: { [id]: { sha256: sha(raw), cancelled: false } },
    projects: { synthetic: { repo: target, config: configPath, configSha256: sha(config),
      recipes: { demo: { prompt: 'Synthetic built-in demo only', adapter: 'mock', context: 'minimal', maxTimeout: 30 } } } } };
  privateWrite(registryPath, json(registry));
  const select = (where = state) => helper('runtime-inbox-select.mjs',
    [inbox, pin, registryPath, where], 0).value;
  const selected = select();
  const idle = { status: 'idle', category: 'no_eligible_job', pin };
  check('pinned_selection', () => assert.deepEqual(selected, { status: 'selected',
    category: 'locally_approved', pin, jobId: id, descriptorSha256: sha(raw), blobSha: blob }));
  const recovered = git(inbox, 'cat-file', 'blob', selected.blobSha);
  check('raw_blob_recovery', () => {
    assert.deepEqual(recovered, raw);
    assert.equal(git(inbox, 'rev-parse', pin + ':' + inboxPath + '/smoke.json').toString().trim(), selected.blobSha);
    assert.equal(sha(recovered), selected.descriptorSha256);
  });

  const descriptorPath = join(privateRoot, 'descriptor.json');
  const bridge = (where, status) => {
    bridgeCalls++;
    return helper('runtime-job-bridge.mjs', [descriptorPath, registryPath, where], status).value;
  };
  // Refuse mismatched raw bytes before writing the descriptor or calling the bridge.
  const dispatch = (bytes, where) => {
    assert.equal(sha(bytes), selected.descriptorSha256);
    const parsed = JSON.parse(bytes);
    assert.equal(parsed.id, selected.jobId);
    assert.equal(parsed.adapter, 'mock');
    privateWrite(descriptorPath, bytes);
    return bridge(where, 0);
  };
  check('digest_mismatch_no_dispatch', () => {
    assert.throws(() => dispatch(Buffer.concat([recovered, Buffer.from(' ')]), state));
    assert.equal(bridgeCalls, 0);
    assert.equal(existsSync(descriptorPath), false);
    assert.deepEqual(readdirSync(state), []);
  });
  let terminal;
  check('verified_mock', () => {
    terminal = dispatch(recovered, state);
    assert.equal(bridgeCalls, 1);
    assert.equal(terminal.status, 'verified');
    assert.equal(terminal.category, 'verified_mock_patch');
    assert.equal(terminal.jobId, id);
    assert.match(terminal.patchDigest, digest);
    assert.equal(terminal.artifact, 'job:' + id + '/candidate');
  });
  const receiptPath = join(state, id, 'receipt.json');
  const receipt = readFileSync(receiptPath);
  check('stored_terminal_receipt', () => assert.deepEqual(JSON.parse(receipt), terminal));
  const projection = (path, flag, status = 0) =>
    helper('runtime-receipt-public.mjs', [path, id, flag], status);
  const omitted = { jobId: id, status: 'verified', category: 'verified_mock_patch' };
  let redacted, published;
  check('explicit_omit_artifact', () => {
    redacted = projection(receiptPath, '--omit-artifact');
    assert.deepEqual(redacted.value, omitted);
  });
  check('explicit_publish_artifact', () => {
    published = projection(receiptPath, '--publish-artifact');
    assert.deepEqual(published.value, { ...omitted, patchDigest: terminal.patchDigest, artifact: terminal.artifact });
  });
  check('stable_projection_replay', () => {
    assert.deepEqual(projection(receiptPath, '--omit-artifact').bytes, redacted.bytes);
    assert.deepEqual(projection(receiptPath, '--publish-artifact').bytes, published.bytes);
  });
  check('completed_selection_idle', () => {
    assert.deepEqual(select(), idle);
    assert.equal(bridgeCalls, 1);
  });
  const names = readdirSync(state, { recursive: true }).sort();
  const result = readFileSync(join(state, id, 'cli-result.json'));
  check('duplicate_bridge_refusal', () => {
    assert.deepEqual(bridge(state, 1), { jobId: id, status: 'rejected', category: 'duplicate_job' });
    assert.deepEqual(readdirSync(state, { recursive: true }).sort(), names);
    assert.deepEqual(readFileSync(receiptPath), receipt);
    assert.deepEqual(readFileSync(join(state, id, 'cli-result.json')), result);
  });
  check('reserved_before_execution', () => {
    mkdirSync(join(reserve, id), { mode: 0o700 });
    assert.deepEqual(select(reserve), idle);
    assert.deepEqual(bridge(reserve, 1), { jobId: id, status: 'rejected', category: 'interrupted_or_running' });
    assert.deepEqual(readdirSync(join(reserve, id)), []);
  });
  check('unapproved_selection_idle', () => {
    privateWrite(registryPath, json({ ...registry, jobs: {} }));
    assert.deepEqual(select(empty), idle);
    assert.deepEqual(readdirSync(empty), []);
  });
  const badReceipt = join(privateRoot, 'bad-receipt.json');
  const rejected = { status: 'rejected', category: 'receipt_not_publishable' };
  check('unexpected_receipt_refused', () => {
    privateWrite(badReceipt, json({ ...terminal, rawLog: 'synthetic-unexpected-field' }));
    assert.deepEqual(projection(badReceipt, '--publish-artifact', 1).value, rejected);
  });
  check('nonterminal_receipt_refused', () => {
    privateWrite(badReceipt, json({ jobId: id, status: 'running', category: 'interrupted_or_running' }));
    assert.deepEqual(projection(badReceipt, '--omit-artifact', 1).value, rejected);
  });
  check('clean_pins_preserved', () => {
    for (const [repo, expected] of [[inbox, pin], [target, targetPin]]) {
      assert.equal(git(repo, 'rev-parse', 'HEAD').toString().trim(), expected);
      assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all').length, 0);
    }
    assert.equal(bridgeCalls, 3); // One verified run and two rejected calls.
  });
}

let failure = null;
try { run(); } catch { failure = stage; }
try { if (root) rmSync(root, { recursive: true, force: true }); } catch { failure = 'cleanup'; }
if (failure) {
  console.log(JSON.stringify({ status: 'failed', category: failure, passed }));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ status: 'passed', category: 'synthetic_mock_composition', checks: passed,
    verifiedMockRuns: 1, duplicateOrReservedRefusals: 2 }));
}
