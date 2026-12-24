#!/usr/bin/env node
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fingerprintRecipient } from './lib.mjs';

const root = mkdtempSync(join(tmpdir(), 'factory-transport-'));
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
    input,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 2 * 1024 * 1024
  });
}
function keygen(name) {
  const identity = join(root, name + '.txt');
  const r = spawnSync('age-keygen', ['-o', identity], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('age-keygen failed');
  chmodSync(identity, 0o600);
  const recipient = spawnSync('age-keygen', ['-y', identity], { encoding: 'utf8' }).stdout.trim();
  return { identity, recipient, sha256: fingerprintRecipient(recipient) };
}
function writeRecipient(name, rec, status) {
  const path = join(root, name + '.json');
  writeFileSync(path, JSON.stringify({
    device_id: name,
    recipient: rec.recipient,
    sha256: rec.sha256,
    status
  }, null, 2) + '\n', { mode: 0o600 });
  return path;
}

const marker = 'SYNTHETIC_PAYLOAD_' + randomBytes(8).toString('hex');
const payload = Buffer.from(marker + '\n');
const payloadHash = createHash('sha256').update(payload).digest('hex');
const a = keygen('a');
const b = keygen('b');
const verified = writeRecipient('verified', a, 'verified');
const pending = writeRecipient('pending', a, 'pending_verification');
const revoked = writeRecipient('revoked', a, 'revoked');
const badFp = join(root, 'badfp.json');
writeFileSync(badFp, JSON.stringify({ device_id: 'badfp', recipient: a.recipient, sha256: '0'.repeat(64), status: 'verified' }) + '\n');
const repo = join(root, 'priv');
mkdirSync(repo, { mode: 0o700 });
const hashChild = join(root, 'hash-stdin.mjs');
writeFileSync(hashChild, `import {createHash} from 'node:crypto';
const chunks=[]; for await (const c of process.stdin) chunks.push(c);
const buf=Buffer.concat(chunks);
process.stdout.write(createHash('sha256').update(buf).digest('hex')+' '+buf.length);
`);

try {
  let r = run('encrypt.mjs', ['--recipient-file', pending, '--envelope-id', 'e1', '--private-repo', repo, '--sender', 'local-dev', '--version', '1'], payload);
  ok('pending_rejected', r.status !== 0 && !r.stderr.includes(marker) && !r.stdout.includes(marker));

  r = run('encrypt.mjs', ['--recipient-file', revoked, '--envelope-id', 'e1', '--private-repo', repo, '--sender', 'local-dev', '--version', '1'], payload);
  ok('revoked_rejected', r.status !== 0);

  r = run('encrypt.mjs', ['--recipient-file', badFp, '--envelope-id', 'e1', '--private-repo', repo, '--sender', 'local-dev', '--version', '1'], payload);
  ok('fingerprint_mismatch_rejected', r.status !== 0);

  r = run('encrypt.mjs', ['--recipient-file', verified, '--envelope-id', 'e1', '--private-repo', repo, '--sender', 'local-dev', '--version', '1'], payload);
  ok('encrypt_ok', r.status === 0 && !r.stdout.includes(marker) && !r.stderr.includes(marker));
  const cipher = join(repo, 'envelopes', 'e1.age');
  const manifest = join(repo, 'envelopes', 'e1.manifest.json');
  ok('cipher_written', existsSync(cipher) && existsSync(manifest));

  r = run('encrypt.mjs', ['--recipient-file', verified, '--envelope-id', 'e1', '--private-repo', repo, '--sender', 'local-dev', '--version', '1'], payload);
  ok('encrypt_replay_rejected', r.status !== 0);

  const injectReplay = join(root, 'inject-replay.json');
  r = run('inject.mjs', ['--identity', a.identity, '--envelope', cipher, '--manifest', manifest, '--replay-log', injectReplay, '--expect-sender', 'local-dev', '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('roundtrip', r.status === 0 && r.stdout.startsWith(payloadHash) && !r.stdout.includes(marker) && !r.stderr.includes(marker));

  r = run('inject.mjs', ['--identity', a.identity, '--envelope', cipher, '--manifest', manifest, '--replay-log', injectReplay, '--expect-sender', 'local-dev', '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('inject_replay_rejected', r.status !== 0);

  const injectReplay2 = join(root, 'inject-replay2.json');
  r = run('inject.mjs', ['--identity', b.identity, '--envelope', cipher, '--manifest', manifest, '--replay-log', injectReplay2, '--expect-sender', 'local-dev', '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('wrong_key_rejected', r.status !== 0 && !existsSync(injectReplay2));

  const tampered = join(root, 'tamper.age');
  const bytes = Buffer.from(readFileSync(cipher));
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(tampered, bytes);
  const tamperManifest = join(root, 'tamper.manifest.json');
  const man0 = JSON.parse(readFileSync(manifest, 'utf8'));
  writeFileSync(tamperManifest, JSON.stringify({
    ...man0,
    envelope_id: 'e1tamper',
    ciphertext_sha256: createHash('sha256').update(bytes).digest('hex')
  }) + '\n');
  r = run('inject.mjs', ['--identity', a.identity, '--envelope', tampered, '--manifest', tamperManifest, '--replay-log', join(root, 'r3.json'), '--expect-sender', 'local-dev', '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('tamper_decrypt_rejected', r.status !== 0);

  const badManifest = join(root, 'bad.manifest.json');
  const man = JSON.parse(readFileSync(manifest, 'utf8'));
  writeFileSync(badManifest, JSON.stringify({ ...man, ciphertext_sha256: '0'.repeat(64) }) + '\n');
  r = run('inject.mjs', ['--identity', a.identity, '--envelope', cipher, '--manifest', badManifest, '--replay-log', join(root, 'r4.json'), '--expect-sender', 'local-dev', '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('hash_mismatch_rejected', r.status !== 0);

  r = run('inject.mjs', ['--identity', a.identity, '--envelope', cipher, '--manifest', manifest, '--replay-log', join(root, 'r5.json'), '--expect-sender', 'other', '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('sender_mismatch_rejected', r.status !== 0);

  r = run('inject.mjs', ['--identity', a.identity, '--envelope', cipher, '--manifest', manifest, '--replay-log', join(root, 'r6.json'), '--expect-sender', 'local-dev', '--expect-version', '2', '--', process.execPath, hashChild]);
  ok('version_mismatch_rejected', r.status !== 0);

  chmodSync(a.identity, 0o644);
  r = run('inject.mjs', ['--identity', a.identity, '--envelope', cipher, '--manifest', manifest, '--replay-log', join(root, 'r7.json'), '--expect-sender', 'local-dev', '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('insecure_mode_rejected', r.status !== 0);
  chmodSync(a.identity, 0o600);

  const link = join(root, 'link.txt');
  symlinkSync(a.identity, link);
  r = run('inject.mjs', ['--identity', link, '--envelope', cipher, '--manifest', manifest, '--replay-log', join(root, 'r8.json'), '--expect-sender', 'local-dev', '--expect-version', '1', '--', process.execPath, hashChild]);
  ok('symlink_identity_rejected', r.status !== 0);

  const envChild = join(root, 'hash-env.mjs');
  writeFileSync(envChild, `import {createHash} from 'node:crypto';
const v=process.env.FACTORY_SYNTHETIC||'';
process.stdout.write(createHash('sha256').update(v).digest('hex'));
`);
  r = run('encrypt.mjs', ['--recipient-file', verified, '--envelope-id', 'e2', '--private-repo', repo, '--sender', 'local-dev', '--version', '1'], payload);
  ok('second_encrypt_ok', r.status === 0);
  r = run('inject.mjs', ['--identity', a.identity, '--envelope', join(repo, 'envelopes', 'e2.age'), '--manifest', join(repo, 'envelopes', 'e2.manifest.json'), '--replay-log', join(root, 'r9.json'), '--expect-sender', 'local-dev', '--expect-version', '1', '--allow-env', 'FACTORY_SYNTHETIC', '--', process.execPath, envChild]);
  ok('allow_env_roundtrip', r.status === 0 && r.stdout.startsWith(payloadHash) && !r.stdout.includes(marker));

  r = run('inject.mjs', ['--identity', a.identity, '--envelope', join(repo, 'envelopes', 'e2.age'), '--manifest', join(repo, 'envelopes', 'e2.manifest.json'), '--replay-log', join(root, 'r10.json'), '--expect-sender', 'local-dev', '--expect-version', '1', '--allow-env', 'bad-name', '--', process.execPath, envChild]);
  ok('bad_env_name_rejected', r.status !== 0);

  const git = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8', cwd: join(transport, '../../..') });
  ok('no_secret_in_git_status', !git.stdout.includes(marker) && !git.stdout.includes('identity.txt'));

  console.log('self-test passed', passed);
} finally {
  rmSync(root, { recursive: true, force: true });
}
