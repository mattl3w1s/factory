#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  SCHEMA, SAME_REPO_SCHEMA, SIGNED_SCOPE_SCHEMA, fail, sha256, parseArgs, requireOpt, safeId,
  assertSafeFile, readJson, runAge, realDir, pinCommit, gitShow, assertOutside, envelopeRel,
  fingerprintRecipient, verifyManifestSignature, loadPinnedScopeRecord, assertAuthorizedScope,
  assertManifestScopeBinding
} from './lib.mjs';

function deliver(plain, opts, childArgv) {
  const allowEnv = opts['allow-env'];
  if (allowEnv) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(allowEnv)) fail('Invalid environment name.');
    const env = { ...process.env, [allowEnv]: plain.toString('utf8') };
    return spawnSync(childArgv[0], childArgv.slice(1), { env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
  }
  return spawnSync(childArgv[0], childArgv.slice(1), { input: plain, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
}

function finish(replayPath, envelopeId, child) {
  if (!child || child.status !== 0) fail('Trusted child failed.');
  let replay = { schema: SCHEMA, ids: [] };
  if (existsSync(replayPath)) {
    replay = readJson(replayPath);
    if (!replay || !Array.isArray(replay.ids)) fail('Invalid replay log.');
  }
  replay.ids.push(envelopeId);
  writeFileSync(replayPath, JSON.stringify(replay, null, 2) + '\n', { mode: 0o600 });
  if (child.stdout) process.stdout.write(child.stdout);
  console.error(JSON.stringify({ envelope_id: envelopeId, status: 'injected' }));
}

function loadAuthorizedBoundScope(checkout, pin, manifest, callerScopeId, recipientId) {
  assertManifestScopeBinding(manifest);
  const boundScopeId = safeId(manifest.scope_id, 'scope id');
  if (callerScopeId !== boundScopeId) fail('Caller scope does not match signed manifest binding.');
  if (manifest.scope_recipient_id !== recipientId) fail('Signed scope recipient does not match inject recipient.');
  const scope = loadPinnedScopeRecord(checkout, pin, boundScopeId);
  if (scope.scope_id !== manifest.scope_id) fail('Service scope mismatch.');
  if (scope.recipient_id !== manifest.scope_recipient_id) fail('Service scope recipient mismatch.');
  if (scope.purpose !== manifest.scope_purpose) fail('Service scope purpose does not match signed manifest binding.');
  assertAuthorizedScope(scope, recipientId);
  return scope;
}

function injectSameRepo(opts) {
  const checkout = realDir(requireOpt(opts, 'factory-checkout'));
  const pin = pinCommit(checkout, requireOpt(opts, 'pin-commit'));
  const identity = requireOpt(opts, 'identity');
  assertOutside(checkout, identity, 'Identity');
  assertSafeFile(identity, 0o600);
  const replayPath = requireOpt(opts, 'replay-log');
  assertOutside(checkout, replayPath, 'Replay log');
  const envelopeId = safeId(requireOpt(opts, 'envelope-id'), 'envelope id');
  const expectVersion = safeId(requireOpt(opts, 'expect-version'), 'version');
  const recipientId = safeId(requireOpt(opts, 'recipient-id'), 'recipient id');
  const childArgv = opts._;
  if (!childArgv.length) fail('Missing trusted child command.');
  if (opts['scope-id'] && !opts['require-signature']) fail('Authorized scope requires --require-signature.');
  if (opts['require-signature'] && !opts['scope-id']) fail('Authorized inject requires --scope-id.');
  const rel = envelopeRel(envelopeId);
  const manifestBuf = gitShow(checkout, pin, rel + '.manifest.json');
  let manifest;
  try { manifest = JSON.parse(Buffer.from(manifestBuf).toString('utf8')); } catch { fail('Invalid manifest.'); }
  if (!manifest || typeof manifest !== 'object') fail('Invalid manifest.');
  if (opts['require-signature']) {
    if (manifest.schema !== SIGNED_SCOPE_SCHEMA) fail('Signed manifest is missing scope binding.');
  } else if (manifest.schema !== SAME_REPO_SCHEMA) {
    fail('Invalid manifest.');
  }
  if (manifest.envelope_id !== envelopeId) fail('Envelope id mismatch.');
  if (manifest.version !== expectVersion) fail('Version mismatch.');
  if (typeof manifest.source_commit === 'string' && manifest.source_commit === pin) {
    // source_commit records encrypt-time HEAD. --pin-commit is the later publication pin.
  }
  const recipientRel = 'coordination/secrets/recipients/' + recipientId + '.json';
  const recipientBuf = gitShow(checkout, pin, recipientRel);
  let recipient;
  try { recipient = JSON.parse(Buffer.from(recipientBuf).toString('utf8')); } catch { fail('Invalid recipient record.'); }
  if (recipient.status !== 'verified') fail('Recipient is not verified.');
  if (recipient.sha256 !== manifest.recipient_sha256) fail('Recipient fingerprint mismatch.');
  if (typeof recipient.recipient !== 'string' || fingerprintRecipient(recipient.recipient) !== recipient.sha256) fail('Recipient fingerprint mismatch.');
  const ciphertext = Buffer.from(gitShow(checkout, pin, rel + '.age'));
  if (sha256(ciphertext) !== manifest.ciphertext_sha256) fail('Envelope hash mismatch.');
  if (opts['expect-hash'] && opts['expect-hash'] !== manifest.ciphertext_sha256) fail('Envelope hash mismatch.');
  if (opts['require-signature']) {
    const allowed = requireOpt(opts, 'allowed-signers');
    const signerId = requireOpt(opts, 'signer-id');
    assertOutside(checkout, allowed, 'Allowed signers');
    let signature;
    try { signature = Buffer.from(gitShow(checkout, pin, rel + '.manifest.json.sig')); }
    catch { fail('Manifest signature missing.'); }
    verifyManifestSignature({
      allowedSigners: allowed,
      signerId,
      manifestBytes: Buffer.from(manifestBuf),
      signatureBytes: signature
    });
    if (typeof manifest.source_commit !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.source_commit)) {
      fail('Signed manifest is missing source pin.');
    }
    loadAuthorizedBoundScope(
      checkout, pin, manifest, safeId(requireOpt(opts, 'scope-id'), 'scope id'), recipientId
    );
  }
  let replay = { schema: SCHEMA, ids: [] };
  if (existsSync(replayPath)) {
    replay = readJson(replayPath);
    if (!replay || !Array.isArray(replay.ids)) fail('Invalid replay log.');
  }
  if (replay.ids.includes(envelopeId)) fail('Replayed envelope id.');
  const plain = runAge(['-d', '-i', identity], ciphertext);
  let child;
  try { child = deliver(plain, opts, childArgv); } finally { plain.fill(0); }
  finish(replayPath, envelopeId, child);
}

function injectHistorical(opts) {
  const identity = requireOpt(opts, 'identity');
  assertSafeFile(identity, 0o600);
  const envelope = requireOpt(opts, 'envelope');
  const manifestPath = requireOpt(opts, 'manifest');
  const replayPath = requireOpt(opts, 'replay-log');
  const expectSender = safeId(requireOpt(opts, 'expect-sender'), 'sender');
  const expectVersion = safeId(requireOpt(opts, 'expect-version'), 'version');
  const childArgv = opts._;
  if (!childArgv.length) fail('Missing trusted child command.');
  const manifest = readJson(manifestPath);
  if (!manifest || manifest.schema !== SCHEMA) fail('Invalid manifest.');
  const envelopeId = safeId(manifest.envelope_id, 'envelope id');
  if (manifest.sender !== expectSender) fail('Sender mismatch.');
  if (manifest.version !== expectVersion) fail('Version mismatch.');
  const ciphertext = readFileSync(envelope);
  if (sha256(ciphertext) !== manifest.ciphertext_sha256) fail('Envelope hash mismatch.');
  let replay = { schema: SCHEMA, ids: [] };
  if (existsSync(replayPath)) {
    replay = readJson(replayPath);
    if (!replay || !Array.isArray(replay.ids)) fail('Invalid replay log.');
  }
  if (replay.ids.includes(envelopeId)) fail('Replayed envelope id.');
  const plain = runAge(['-d', '-i', identity], ciphertext);
  let child;
  try { child = deliver(plain, opts, childArgv); } finally { plain.fill(0); }
  finish(replayPath, envelopeId, child);
}

function main() {
  const opts = parseArgs(process.argv.slice(2), {
    identity: 'str',
    envelope: 'str',
    manifest: 'str',
    'replay-log': 'str',
    'expect-sender': 'str',
    'expect-version': 'str',
    'expect-hash': 'str',
    'allow-env': 'str',
    'factory-checkout': 'str',
    'pin-commit': 'str',
    'envelope-id': 'str',
    'recipient-id': 'str',
    'allowed-signers': 'str',
    'signer-id': 'str',
    'require-signature': 'bool',
    'scope-id': 'str'
  });
  if (opts['factory-checkout']) return injectSameRepo(opts);
  return injectHistorical(opts);
}

try { main(); } catch (e) {
  console.error(e.safe ? e.message : 'Inject failed.');
  process.exitCode = 1;
}
