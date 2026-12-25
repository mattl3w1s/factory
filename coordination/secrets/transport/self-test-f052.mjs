#!/usr/bin/env node
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fingerprintRecipient } from './lib.mjs';

const root = mkdtempSync(join(tmpdir(), 'factory-f052-'));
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
writeScope('altscope', { purpose: 'fixture-alt' });
writeScope('pendingscope', { status: 'pending' });
git(checkout, ['add', 'coordination/secrets']);
git(checkout, ['commit', '-qm', 'recipient-and-scopes']);
const sourceCommit = git(checkout, ['rev-parse', 'HEAD']);

const signer = join(root, 'signer');
ssh(['-t', 'ed25519', '-N', '', '-f', signer, '-C', 'synth-f052', '-q']);
chmodSync(signer, 0o600);
const pub = readFileSync(signer + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
const allowed = join(root, 'allowed_signers');
writeFileSync(allowed, 'synth-signer namespaces="factory-envelope" ' + pub + '\n');
chmodSync(allowed, 0o600);

const marker = 'SYNTHETIC_F052_' + randomBytes(6).toString('hex');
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

function signedEncrypt(envelopeId, extra = {}) {
  const args = [
    '--factory-checkout', checkout, '--recipient-id', 'synth', '--envelope-id', envelopeId,
    '--replay-log', join(root, extra.replay || ('replay-' + envelopeId + '.json')), '--version', '1',
    '--signing-key', signer
  ];
  if (extra.scope !== null) args.push('--scope-id', extra.scope || 'okscope');
  return run('encrypt.mjs', args, payload);
}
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

try {
  let r = signedEncrypt('s1');
  ok('signed_encrypt_binds_scope', r.status === 0 && existsSync(join(checkout, 'coordination/secrets/envelopes/s1.manifest.json.sig')));
  const manifestPath = join(checkout, 'coordination/secrets/envelopes/s1.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  ok('signed_manifest_binds_scope_bytes', manifest.schema === 3 && manifest.scope_id === 'okscope' && manifest.scope_recipient_id === 'synth' && manifest.scope_purpose === 'fixture-delivery' && manifest.source_commit === sourceCommit);

  r = signedEncrypt('noscope', { scope: null, replay: 'replay-noscope.json' });
  ok('signed_encrypt_requires_scope', r.status !== 0 && !existsSync(join(checkout, 'coordination/secrets/envelopes/noscope.age')));

  git(checkout, ['add', 'coordination/secrets/envelopes']);
  git(checkout, ['commit', '-qm', 'signed-envelope']);
  const pin = git(checkout, ['rev-parse', 'HEAD']);
  ok('source_and_publication_pins_distinguished', manifest.source_commit !== pin && /^[0-9a-f]{40}$/.test(pin));

  r = authorizedInject(pin, {}, 'inj-ok.json');
  ok('correct_signed_roundtrip', r.status === 0 && r.stdout.startsWith(payloadHash) && !(`${r.stdout}${r.stderr}`).includes(marker));

  r = authorizedInject(pin, { scope: 'altscope', child: markerChild }, 'inj-sub.json');
  ok('scope_substitution_rejected', r.status !== 0 && !existsSync(childMark));

  r = authorizedInject(pin, { scope: null, child: markerChild }, 'inj-noscope.json');
  ok('missing_caller_scope_rejected', r.status !== 0 && !existsSync(childMark));

  r = authorizedInject(pin, { version: '2', child: markerChild }, 'inj-ver.json');
  ok('version_mismatch_rejected', r.status !== 0 && !existsSync(childMark));

  r = authorizedInject(pin, { child: markerChild }, 'inj-ok.json');
  ok('replay_rejected', r.status !== 0 && !existsSync(childMark));

  r = run('inject.mjs', [
    '--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', 's1',
    '--recipient-id', 'synth', '--identity', identity, '--replay-log', join(root, 'inj-nosig.json'),
    '--expect-version', '1', '--require-signature', '--scope-id', 'okscope',
    '--', process.execPath, markerChild
  ]);
  ok('signature_required_rejected', r.status !== 0 && !existsSync(childMark));

  const otherSigner = join(root, 'other-signer');
  ssh(['-t', 'ed25519', '-N', '', '-f', otherSigner, '-C', 'other-f052', '-q']);
  chmodSync(otherSigner, 0o600);
  const otherPub = readFileSync(otherSigner + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
  const untrustedAllowed = join(root, 'untrusted_allowed');
  writeFileSync(untrustedAllowed, 'other-signer namespaces="factory-envelope" ' + otherPub + '\n');
  chmodSync(untrustedAllowed, 0o600);
  r = authorizedInject(pin, { allowed: untrustedAllowed, signer: 'other-signer', child: markerChild }, 'inj-trust.json');
  ok('independent_sender_trust_required', r.status !== 0 && !existsSync(childMark));

  const unboundId = 'legacy2';
  r = run('encrypt.mjs', [
    '--factory-checkout', checkout, '--recipient-id', 'synth', '--envelope-id', unboundId,
    '--replay-log', join(root, 'replay-legacy.json'), '--version', '1'
  ], payload);
  ok('unsigned_legacy_encrypt_for_binding_fixture', r.status === 0);
  const unboundMan = join(checkout, 'coordination/secrets/envelopes/' + unboundId + '.manifest.json');
  ssh(['-Y', 'sign', '-f', signer, '-n', 'factory-envelope', unboundMan]);
  git(checkout, ['add', 'coordination/secrets/envelopes']);
  git(checkout, ['commit', '-qm', 'schema2-signed-unbound']);
  const unboundPin = git(checkout, ['rev-parse', 'HEAD']);
  r = authorizedInject(unboundPin, { envelope: unboundId, child: markerChild }, 'inj-unbound.json');
  ok('missing_scope_binding_rejected', r.status !== 0 && !existsSync(childMark));

  r = signedEncrypt('sp', { scope: 'pendingscope' });
  ok('pending_label_may_be_bound_not_granted', r.status === 0);
  git(checkout, ['add', 'coordination/secrets/envelopes']);
  git(checkout, ['commit', '-qm', 'pending-bound']);
  const pendingPin = git(checkout, ['rev-parse', 'HEAD']);
  r = authorizedInject(pendingPin, { envelope: 'sp', scope: 'pendingscope', child: markerChild }, 'inj-pending.json');
  ok('unauthorized_bound_label_rejected', r.status !== 0 && !existsSync(childMark));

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

  r = run('inject.mjs', [
    '--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', 's1',
    '--recipient-id', 'synth', '--identity', identity, '--replay-log', join(root, 'inj-schema3-unsigned.json'),
    '--expect-version', '1', '--', process.execPath, markerChild
  ]);
  ok('authorized_envelope_rejected_on_unsigned_path', r.status !== 0 && !existsSync(childMark));

  const cand = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8', cwd: join(transport, '../../..') });
  ok('no_secret_in_candidate_status', !cand.stdout.includes(marker) && !cand.stdout.includes('signer'));

  const f007 = spawnSync(process.execPath, [join(transport, 'self-test.mjs')], { encoding: 'utf8', timeout: 60000 });
  ok('f007_self_test_preserved', f007.status === 0);
  const f015 = spawnSync(process.execPath, [join(transport, 'self-test-f015.mjs')], { encoding: 'utf8', timeout: 60000 });
  ok('f015_self_test_preserved', f015.status === 0);
  const f028 = spawnSync(process.execPath, [join(transport, 'self-test-f028.mjs')], { encoding: 'utf8', timeout: 90000 });
  ok('f028_self_test_preserved', f028.status === 0);
  const f046 = spawnSync(process.execPath, [join(transport, 'self-test-f046.mjs')], { encoding: 'utf8', timeout: 120000 });
  ok('f046_self_test_preserved', f046.status === 0);

  console.log('f052 self-test passed', passed);
} finally {
  rmSync(root, { recursive: true, force: true });
}
