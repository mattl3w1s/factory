#!/usr/bin/env node
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fingerprintRecipient } from './lib.mjs';

const root = mkdtempSync(join(tmpdir(), 'factory-f028-'));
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
function ssh(args, input) {
  return spawnSync('ssh-keygen', args, { input, encoding: 'utf8', timeout: 15000 });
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
writeFileSync(join(checkout, 'coordination/secrets/recipients/synth.json'), JSON.stringify({
  device_id: 'synth', recipient, sha256: fingerprintRecipient(recipient), status: 'verified'
}, null, 2) + '\n');
git(checkout, ['add', 'coordination/secrets/recipients/synth.json']);
git(checkout, ['commit', '-qm', 'recipient']);
mkdirSync(join(checkout, 'coordination/secrets/scopes'), { recursive: true });
writeFileSync(join(checkout, 'coordination/secrets/scopes/f028scope.json'), JSON.stringify({
  scope_id: 'f028scope', recipient_id: 'synth', purpose: 'fixture-delivery', status: 'authorized', created_at: '2026-12-24T00:00:00Z'
}, null, 2) + '\n');
git(checkout, ['add', 'coordination/secrets/scopes/f028scope.json']);
git(checkout, ['commit', '-qm', 'fixture-scope']);

const signer = join(root, 'signer');
ssh(['-t', 'ed25519', '-N', '', '-f', signer, '-C', 'synth-f028', '-q']);
chmodSync(signer, 0o600);
const otherSigner = join(root, 'other-signer');
ssh(['-t', 'ed25519', '-N', '', '-f', otherSigner, '-C', 'other-f028', '-q']);
chmodSync(otherSigner, 0o600);
const pub = readFileSync(signer + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
const allowed = join(root, 'allowed_signers');
writeFileSync(allowed, 'synth-signer namespaces="factory-envelope" ' + pub + '\n');
chmodSync(allowed, 0o600);

const marker = 'SYNTHETIC_F028_' + randomBytes(6).toString('hex');
const payload = Buffer.from(marker + '\n');
const payloadHash = createHash('sha256').update(payload).digest('hex');
const hashChild = join(root, 'hash-stdin.mjs');
writeFileSync(hashChild, `import {createHash} from 'node:crypto';
const chunks=[]; for await (const c of process.stdin) chunks.push(c);
const buf=Buffer.concat(chunks);
process.stdout.write(createHash('sha256').update(buf).digest('hex'));
`);
const markerChild = join(root, 'marker-child.mjs');
const childMark = join(root, 'child-ran');
writeFileSync(markerChild, `import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(childMark)}, 'ran');
`);

function signedInject(pin, extra = [], replayName = 'inj.json') {
  return run('inject.mjs', [
    '--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', extra.envelope || 's1',
    '--recipient-id', extra.recipient || 'synth', '--identity', identity,
    '--replay-log', join(root, replayName), '--expect-version', extra.version || '1',
    '--allowed-signers', extra.allowed || allowed, '--signer-id', extra.signer || 'synth-signer',
    '--require-signature', '--scope-id', extra.scope || 'f028scope',
    '--', process.execPath, extra.child || hashChild
  ]);
}

try {
  let r = run('encrypt.mjs', [
    '--factory-checkout', checkout, '--recipient-id', 'synth', '--envelope-id', 's1',
    '--replay-log', join(root, 'replay.json'), '--version', '1', '--signing-key', signer,
    '--scope-id', 'f028scope'
  ], payload);
  ok('signed_encrypt', r.status === 0 && existsSync(join(checkout, 'coordination/secrets/envelopes/s1.age')) && existsSync(join(checkout, 'coordination/secrets/envelopes/s1.manifest.json.sig')));
  const manifest = JSON.parse(readFileSync(join(checkout, 'coordination/secrets/envelopes/s1.manifest.json'), 'utf8'));
  ok('signed_manifest_binds_fields', manifest.envelope_id === 's1' && manifest.version === '1' && manifest.ciphertext_sha256 && manifest.recipient_sha256 && manifest.source_commit && manifest.scope_id === 'f028scope' && manifest.scope_recipient_id === 'synth' && manifest.scope_purpose === 'fixture-delivery');
  git(checkout, ['add', 'coordination/secrets/envelopes']);
  git(checkout, ['commit', '-qm', 'signed-envelope']);
  const pin = git(checkout, ['rev-parse', 'HEAD']);

  r = signedInject(pin, {}, 'inj-ok.json');
  ok('signed_roundtrip', r.status === 0 && r.stdout.startsWith(payloadHash) && !(`${r.stdout}${r.stderr}`).includes(marker));

  r = run('inject.mjs', [
    '--factory-checkout', checkout, '--pin-commit', pin, '--envelope-id', 's1', '--recipient-id', 'synth',
    '--identity', identity, '--replay-log', join(root, 'inj-nosig.json'), '--expect-version', '1',
    '--require-signature', '--scope-id', 'f028scope', '--', process.execPath, markerChild
  ]);
  ok('missing_external_trust_rejected', r.status !== 0 && !existsSync(childMark));

  const insideAllowed = join(checkout, 'allowed_signers');
  writeFileSync(insideAllowed, readFileSync(allowed));
  r = signedInject(pin, { allowed: insideAllowed }, 'inj-inside.json');
  ok('allowed_signers_inside_checkout_rejected', r.status !== 0);

  r = signedInject(pin, { signer: 'other-signer' }, 'inj-wrong-id.json');
  ok('wrong_signer_rejected', r.status !== 0);

  const untrustedAllowed = join(root, 'untrusted_allowed');
  const otherPub = readFileSync(otherSigner + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
  writeFileSync(untrustedAllowed, 'other-signer namespaces="factory-envelope" ' + otherPub + '\n');
  r = signedInject(pin, { allowed: untrustedAllowed, signer: 'other-signer' }, 'inj-untrusted.json');
  ok('untrusted_signer_rejected', r.status !== 0);

  r = signedInject(pin, { version: '2' }, 'inj-ver.json');
  ok('version_mismatch_rejected', r.status !== 0);

  r = signedInject('0'.repeat(40), {}, 'inj-pin.json');
  ok('pin_mismatch_rejected', r.status !== 0);

  r = signedInject(pin, { recipient: 'missing' }, 'inj-recip.json');
  ok('wrong_recipient_rejected', r.status !== 0);

  r = signedInject(pin, {}, 'inj-ok.json');
  ok('replay_rejected', r.status !== 0);

  const manPath = join(checkout, 'coordination/secrets/envelopes/s1.manifest.json');
  const originalManifest = readFileSync(manPath);
  writeFileSync(manPath, originalManifest.toString('utf8').replace('"version": "1"', '"version": "9"'));
  git(checkout, ['add', manPath]);
  git(checkout, ['commit', '-qm', 'modified-manifest']);
  const badManPin = git(checkout, ['rev-parse', 'HEAD']);
  r = signedInject(badManPin, { version: '9' }, 'inj-modman.json');
  ok('modified_manifest_rejected', r.status !== 0);

  writeFileSync(manPath, originalManifest);
  const cipherPath = join(checkout, 'coordination/secrets/envelopes/s1.age');
  const cipher = readFileSync(cipherPath);
  cipher[cipher.length - 1] ^= 1;
  writeFileSync(cipherPath, cipher);
  git(checkout, ['add', 'coordination/secrets/envelopes']);
  git(checkout, ['commit', '-qm', 'modified-cipher']);
  const badCipherPin = git(checkout, ['rev-parse', 'HEAD']);
  r = signedInject(badCipherPin, {}, 'inj-modcip.json');
  ok('modified_ciphertext_rejected', r.status !== 0);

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
    '--factory-checkout', checkout, '--pin-commit', unsignedPin, '--envelope-id', 'u1',
    '--recipient-id', 'synth', '--identity', identity, '--replay-log', join(root, 'inj-unsigned-req.json'),
    '--expect-version', '1', '--require-signature', '--scope-id', 'f028scope', '--allowed-signers', allowed, '--signer-id', 'synth-signer',
    '--', process.execPath, markerChild
  ]);
  ok('unsigned_rejected_when_signature_required', r.status !== 0 && !existsSync(childMark));

  const cand = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8', cwd: join(transport, '../../..') });
  ok('no_secret_in_candidate_status', !cand.stdout.includes(marker) && !cand.stdout.includes('signer'));

  const f007 = spawnSync(process.execPath, [join(transport, 'self-test.mjs')], { encoding: 'utf8', timeout: 60000 });
  ok('f007_self_test_preserved', f007.status === 0);
  const f015 = spawnSync(process.execPath, [join(transport, 'self-test-f015.mjs')], { encoding: 'utf8', timeout: 60000 });
  ok('f015_self_test_preserved', f015.status === 0);

  console.log('f028 self-test passed', passed);
} finally {
  rmSync(root, { recursive: true, force: true });
}
