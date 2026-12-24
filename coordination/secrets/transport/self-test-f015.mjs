#!/usr/bin/env node
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync, symlinkSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fingerprintRecipient } from './lib.mjs';

const root = mkdtempSync(join(tmpdir(), 'factory-f015-'));
chmodSync(root, 0o700);
const transport = new URL('.', import.meta.url).pathname;
let passed = 0;
function ok(name, cond) {
  if (!cond) throw new Error('FAIL ' + name);
  passed++;
  console.log('PASS ' + name);
}
function run(script, args, input) {
  return spawnSync(process.execPath, [join(transport, script), ...args], {
    input, encoding: 'utf8', timeout: 30000, maxBuffer: 2 * 1024 * 1024
  });
}
function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git failed ' + args.join(' '));
  return r.stdout.trim();
}

const checkout = join(root, 'factory');
mkdirSync(join(checkout, 'coordination/secrets/recipients'), { recursive: true });
mkdirSync(join(checkout, 'coordination/secrets/envelopes'), { recursive: true });
spawnSync('git', ['init', '-q', checkout]);
git(checkout, ['config', 'user.name', 'Factory']);
git(checkout, ['config', 'user.email', 'factory@localhost']);
writeFileSync(join(checkout, 'README'), 'fixture\n');
git(checkout, ['add', 'README']);
git(checkout, ['commit', '-qm', 'base']);

const identity = join(root, 'id.txt');
spawnSync('age-keygen', ['-o', identity], { encoding: 'utf8' });
chmodSync(identity, 0o600);
const recipient = spawnSync('age-keygen', ['-y', identity], { encoding: 'utf8' }).stdout.trim();
const recPath = join(checkout, 'coordination/secrets/recipients/synth.json');
writeFileSync(recPath, JSON.stringify({
  device_id: 'synth', recipient, sha256: fingerprintRecipient(recipient), status: 'verified'
}, null, 2) + '\n');
git(checkout, ['add', 'coordination/secrets/recipients/synth.json']);
git(checkout, ['commit', '-qm', 'recipient']);

const pendingPath = join(checkout, 'coordination/secrets/recipients/pending.json');
writeFileSync(pendingPath, JSON.stringify({
  device_id: 'pending', recipient, sha256: fingerprintRecipient(recipient), status: 'pending_verification'
}, null, 2) + '\n');

const marker = 'SYNTHETIC_F015_' + randomBytes(6).toString('hex');
const payload = Buffer.from(marker + '\n');
const payloadHash = createHash('sha256').update(payload).digest('hex');
const replay = join(root, 'replay.json');
const hashChild = join(root, 'hash-stdin.mjs');
writeFileSync(hashChild, `import {createHash} from 'node:crypto';
const chunks=[]; for await (const c of process.stdin) chunks.push(c);
const buf=Buffer.concat(chunks);
process.stdout.write(createHash('sha256').update(buf).digest('hex'));
`);

try {
  let r = run('encrypt.mjs', ['--factory-checkout', checkout, '--recipient-id', 'pending', '--envelope-id', 'e1', '--replay-log', replay, '--version', '1'], payload);
  ok('pending_rejected', r.status !== 0 && !(`${r.stdout}${r.stderr}`).includes(marker));

  const external = join(root, 'external-verified.json');
  writeFileSync(external, readFileSync(recPath));
  r = run('encrypt.mjs', ['--factory-checkout', checkout, '--recipient-id', 'synth', '--recipient-file', external, '--envelope-id', 'probe01', '--replay-log', replay, '--version', '1'], payload);
  ok('external_recipient_file_rejected', r.status !== 0 && !existsSync(join(checkout, 'coordination/secrets/envelopes/probe01.age')));

  r = run('encrypt.mjs', ['--factory-checkout', checkout, '--recipient-id', 'synth', '--envelope-id', 'e1', '--replay-log', join(checkout, 'replay.json'), '--version', '1'], payload);
  ok('replay_inside_checkout_rejected', r.status !== 0);

  r = run('encrypt.mjs', ['--factory-checkout', checkout, '--recipient-id', 'synth', '--envelope-id', 'e1', '--replay-log', replay, '--version', '1'], payload);
  ok('same_repo_encrypt', r.status === 0 && existsSync(join(checkout, 'coordination/secrets/envelopes/e1.age')));
  git(checkout, ['add', 'coordination/secrets/envelopes']);
  git(checkout, ['commit', '-qm', 'envelope']);
  const pin = git(checkout, ['rev-parse', 'HEAD']);

  r = run('inject.mjs', ['--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', 'e1', '--recipient-id', 'synth', '--identity', identity, '--replay-log', join(root, 'inj.json'), '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('same_repo_roundtrip', r.status === 0 && r.stdout.startsWith(payloadHash) && !(`${r.stdout}${r.stderr}`).includes(marker));

  r = run('inject.mjs', ['--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', 'e1', '--recipient-id', 'synth', '--identity', identity, '--replay-log', join(root, 'inj.json'), '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('replay_rejected', r.status !== 0);

  r = run('inject.mjs', ['--factory-checkout', checkout, '--pin-commit', '0'.repeat(40), '--envelope-id', 'e1', '--recipient-id', 'synth', '--identity', identity, '--replay-log', join(root, 'inj2.json'), '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('forged_pin_rejected', r.status !== 0);

  r = run('inject.mjs', ['--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', 'e1', '--recipient-id', 'synth', '--identity', identity, '--replay-log', join(root, 'inj3.json'), '--expect-version', '1', '--expect-hash', '0'.repeat(64), '--', process.execPath, hashChild]);
  ok('hash_mismatch_rejected', r.status !== 0);

  const otherId = join(root, 'other.txt');
  spawnSync('age-keygen', ['-o', otherId], { encoding: 'utf8' });
  chmodSync(otherId, 0o600);
  r = run('inject.mjs', ['--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', 'e1', '--recipient-id', 'synth', '--identity', otherId, '--replay-log', join(root, 'inj4.json'), '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('wrong_key_rejected', r.status !== 0);

  r = run('inject.mjs', ['--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', 'e1', '--recipient-id', 'missing', '--identity', identity, '--replay-log', join(root, 'inj5.json'), '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('missing_recipient_rejected', r.status !== 0);

  const insideId = join(checkout, 'identity.txt');
  writeFileSync(insideId, 'nope\n');
  chmodSync(insideId, 0o600);
  r = run('inject.mjs', ['--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', 'e1', '--recipient-id', 'synth', '--identity', insideId, '--replay-log', join(root, 'inj6.json'), '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('identity_inside_checkout_rejected', r.status !== 0);

  const envDir = join(checkout, 'coordination/secrets/envelopes');
  symlinkSync('/tmp', join(envDir, 'escape'));
  r = run('encrypt.mjs', ['--factory-checkout', checkout, '--recipient-id', 'synth', '--envelope-id', 'e2', '--replay-log', join(root, 'replay2.json'), '--version', '1'], payload);
  ok('symlink_escape_rejected', r.status !== 0);

  const cipher = readFileSync(join(checkout, 'coordination/secrets/envelopes/e1.age'));
  cipher[cipher.length - 1] ^= 1;
  writeFileSync(join(checkout, 'coordination/secrets/envelopes/e1.age'), cipher);
  git(checkout, ['add', 'coordination/secrets/envelopes/e1.age']);
  git(checkout, ['commit', '-qm', 'tamper']);
  const tamperPin = git(checkout, ['rev-parse', 'HEAD']);
  r = run('inject.mjs', ['--factory-checkout', checkout, '--pin-commit', tamperPin, '--envelope-id', 'e1', '--recipient-id', 'synth', '--identity', identity, '--replay-log', join(root, 'inj7.json'), '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('tamper_rejected', r.status !== 0);

  const cand = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8', cwd: join(transport, '../../..') });
  ok('no_secret_in_candidate_status', !cand.stdout.includes(marker) && !cand.stdout.includes('identity.txt'));

  const f007 = spawnSync(process.execPath, [join(transport, 'self-test.mjs')], { encoding: 'utf8', timeout: 60000 });
  ok('f007_self_test_preserved', f007.status === 0);

  console.log('f015 self-test passed', passed);
} finally {
  rmSync(root, { recursive: true, force: true });
}
