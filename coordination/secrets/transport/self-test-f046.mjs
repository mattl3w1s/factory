#!/usr/bin/env node
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fingerprintRecipient } from './lib.mjs';

const root = mkdtempSync(join(tmpdir(), 'factory-f046-'));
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
function ssh(args) {
  return spawnSync('ssh-keygen', args, { encoding: 'utf8', timeout: 15000 });
}

const checkout = join(root, 'factory');
mkdirSync(join(checkout, 'coordination/secrets/recipients'), { recursive: true });
mkdirSync(join(checkout, 'coordination/secrets/envelopes'), { recursive: true });
mkdirSync(join(checkout, 'coordination/secrets/scopes'), { recursive: true });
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
writeFileSync(join(checkout, 'coordination/secrets/recipients/synth.json'), JSON.stringify({
  device_id: 'synth', recipient, sha256: fingerprintRecipient(recipient), status: 'verified'
}, null, 2) + '\n');

function writeScope(id, fields) {
  writeFileSync(join(checkout, 'coordination/secrets/scopes/' + id + '.json'), JSON.stringify({
    scope_id: id, recipient_id: 'synth', purpose: 'fixture-delivery', status: 'authorized',
    created_at: '2026-12-24T00:00:00Z', ...fields
  }, null, 2) + '\n');
}
writeScope('okscope', {});
writeScope('pendingscope', { status: 'pending' });
writeScope('synthscope', { purpose: 'synthetic-only' });
writeScope('otherscope', { recipient_id: 'other' });
writeScope('mismatchscope', { scope_id: 'different' });
git(checkout, ['add', 'coordination/secrets']);
git(checkout, ['commit', '-qm', 'recipient-and-scopes']);

const signer = join(root, 'signer');
ssh(['-t', 'ed25519', '-N', '', '-f', signer, '-C', 'synth-f046', '-q']);
chmodSync(signer, 0o600);
const pub = readFileSync(signer + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
const allowed = join(root, 'allowed_signers');
writeFileSync(allowed, 'synth-signer namespaces="factory-envelope" ' + pub + '\n');
chmodSync(allowed, 0o600);

const marker = 'SYNTHETIC_F046_' + randomBytes(6).toString('hex');
const payload = Buffer.from(marker + '\n');
const payloadHash = createHash('sha256').update(payload).digest('hex');
const hashChild = join(root, 'hash-stdin.mjs');
writeFileSync(hashChild, `import {createHash} from 'node:crypto';
const chunks=[]; for await (const c of process.stdin) chunks.push(c);
process.stdout.write(createHash('sha256').update(Buffer.concat(chunks)).digest('hex'));
`);
const markerChild = join(root, 'marker-child.mjs');
const childMark = join(root, 'child-ran');
writeFileSync(markerChild, `import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(childMark)}, 'ran');
`);

function authorizedInject(pin, extra = {}, replayName = 'inj.json') {
  const args = [
    '--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', extra.envelope || 's1',
    '--recipient-id', extra.recipient || 'synth', '--identity', identity,
    '--replay-log', join(root, replayName), '--expect-version', extra.version || '1',
    '--allowed-signers', extra.allowed || allowed, '--signer-id', extra.signer || 'synth-signer',
    '--require-signature'
  ];
  if (extra.scope !== null) args.push('--scope-id', extra.scope || 'okscope');
  args.push('--', process.execPath, extra.child || hashChild);
  return run('inject.mjs', args);
}
function signedEncrypt(envelopeId, scopeId, replayName) {
  return run('encrypt.mjs', [
    '--factory-checkout', checkout, '--recipient-id', 'synth', '--envelope-id', envelopeId,
    '--replay-log', join(root, replayName), '--version', '1', '--signing-key', signer,
    '--scope-id', scopeId
  ], payload);
}

try {
  let r = signedEncrypt('s1', 'okscope', 'replay.json');
  ok('signed_encrypt', r.status === 0 && existsSync(join(checkout, 'coordination/secrets/envelopes/s1.manifest.json.sig')));
  r = signedEncrypt('sp', 'pendingscope', 'replay-p.json');
  ok('signed_encrypt_pending_label_fixture', r.status === 0);
  r = signedEncrypt('ss', 'synthscope', 'replay-s.json');
  ok('signed_encrypt_synth_label_fixture', r.status === 0);
  r = signedEncrypt('so', 'otherscope', 'replay-o.json');
  ok('signed_encrypt_other_recipient_rejected', r.status !== 0);
  r = signedEncrypt('sm', 'mismatchscope', 'replay-m.json');
  ok('signed_encrypt_scope_id_mismatch_rejected', r.status !== 0);
  git(checkout, ['add', 'coordination/secrets/envelopes']);
  git(checkout, ['commit', '-qm', 'signed-envelope']);
  const pin = git(checkout, ['rev-parse', 'HEAD']);

  r = authorizedInject(pin, {}, 'inj-ok.json');
  ok('authorized_scope_roundtrip', r.status === 0 && r.stdout.startsWith(payloadHash) && !(`${r.stdout}${r.stderr}`).includes(marker));

  r = authorizedInject(pin, { scope: null, child: markerChild }, 'inj-noscope.json');
  ok('missing_scope_id_rejected', r.status !== 0 && !existsSync(childMark));

  r = authorizedInject(pin, { scope: 'missing', child: markerChild }, 'inj-missing.json');
  ok('missing_label_rejected', r.status !== 0 && !existsSync(childMark));

  r = authorizedInject(pin, { envelope: 'sp', scope: 'pendingscope', child: markerChild }, 'inj-pending.json');
  ok('pending_scope_rejected', r.status !== 0 && !existsSync(childMark));

  r = authorizedInject(pin, { envelope: 'ss', scope: 'synthscope', child: markerChild }, 'inj-synth.json');
  ok('synthetic_only_purpose_rejected', r.status !== 0 && !existsSync(childMark));

  r = authorizedInject(pin, { scope: 'otherscope', child: markerChild }, 'inj-recip.json');
  ok('scope_recipient_mismatch_rejected', r.status !== 0 && !existsSync(childMark));

  r = authorizedInject(pin, { scope: 'mismatchscope', child: markerChild }, 'inj-id.json');
  ok('scope_id_mismatch_rejected', r.status !== 0 && !existsSync(childMark));

  r = run('inject.mjs', [
    '--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', 's1',
    '--recipient-id', 'synth', '--identity', identity, '--replay-log', join(root, 'inj-scope-nosig.json'),
    '--expect-version', '1', '--scope-id', 'okscope', '--', process.execPath, markerChild
  ]);
  ok('scope_without_signature_rejected', r.status !== 0 && !existsSync(childMark));

  r = run('encrypt.mjs', [
    '--factory-checkout', checkout, '--recipient-id', 'synth', '--envelope-id', 'u1',
    '--replay-log', join(root, 'replay-u.json'), '--version', '1'
  ], payload);
  ok('unsigned_synthetic_encrypt', r.status === 0);
  git(checkout, ['add', 'coordination/secrets/envelopes']);
  git(checkout, ['commit', '-qm', 'unsigned-envelope']);
  const unsignedPin = git(checkout, ['rev-parse', 'HEAD']);
  r = run('inject.mjs', [
    '--factory-checkout', checkout, '--pin-commit', unsignedPin, '--envelope-id', 'u1',
    '--recipient-id', 'synth', '--identity', identity, '--replay-log', join(root, 'inj-unsigned.json'),
    '--expect-version', '1', '--', process.execPath, hashChild
  ]);
  ok('legacy_unsigned_synthetic_path', r.status === 0 && r.stdout.startsWith(payloadHash));

  const cand = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8', cwd: join(transport, '../../..') });
  ok('no_secret_in_candidate_status', !cand.stdout.includes(marker) && !cand.stdout.includes('signer'));

  const f007 = spawnSync(process.execPath, [join(transport, 'self-test.mjs')], { encoding: 'utf8', timeout: 60000 });
  ok('f007_self_test_preserved', f007.status === 0);
  const f015 = spawnSync(process.execPath, [join(transport, 'self-test-f015.mjs')], { encoding: 'utf8', timeout: 60000 });
  ok('f015_self_test_preserved', f015.status === 0);
  const f028 = spawnSync(process.execPath, [join(transport, 'self-test-f028.mjs')], { encoding: 'utf8', timeout: 90000 });
  ok('f028_self_test_preserved', f028.status === 0);

  console.log('f046 self-test passed', passed);
} finally {
  rmSync(root, { recursive: true, force: true });
}
