#!/usr/bin/env node
import { mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import {
  SCHEMA, SAME_REPO_SCHEMA, SIGNED_SCOPE_SCHEMA, fail, sha256, loadVerifiedRecipient, parseArgs,
  requireOpt, safeId, runAge, realDir, git, gitShow, assertNoSymlinkEscape, envelopeRel,
  assertOutside, fingerprintRecipient, signManifestFile, loadPinnedScopeRecord
} from './lib.mjs';
import { resolve, relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', c => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', () => reject(new Error('Stdin failed.')));
  });
}

function loadPinnedCheckoutRecipient(checkout, opts) {
  const recipientId = safeId(requireOpt(opts, 'recipient-id'), 'recipient id');
  const rel = 'coordination/secrets/recipients/' + recipientId + '.json';
  assertNoSymlinkEscape(checkout, rel);
  if (opts['recipient-file']) {
    const given = resolve(opts['recipient-file']);
    let target = given;
    try { target = realpathSync(given); } catch {}
    const expected = resolve(checkout, rel);
    let expectedReal = expected;
    try { expectedReal = realpathSync(expected); } catch {}
    const relToCheckout = relative(checkout, target);
    if (relToCheckout.startsWith('..') || target !== expectedReal) fail('Recipient file must be the pinned checkout registry entry.');
  }
  const head = String(git(checkout, ['rev-parse', 'HEAD'])).trim();
  let pinned;
  try { pinned = JSON.parse(Buffer.from(gitShow(checkout, head, rel)).toString('utf8')); }
  catch { fail('Pinned recipient metadata missing.'); }
  const working = loadVerifiedRecipient(join(checkout, rel));
  if (!pinned || pinned.status !== 'verified') fail('Recipient is not verified.');
  if (typeof pinned.recipient !== 'string' || fingerprintRecipient(pinned.recipient) !== pinned.sha256) fail('Recipient fingerprint mismatch.');
  if (working.sha256 !== pinned.sha256 || working.recipient !== pinned.recipient || working.status !== pinned.status) {
    fail('Recipient metadata does not match pinned checkout.');
  }
  return working;
}

function loadPinnedCheckoutScope(checkout, pin, opts, recipientId) {
  const scopeId = safeId(requireOpt(opts, 'scope-id'), 'scope id');
  const scope = loadPinnedScopeRecord(checkout, pin, scopeId);
  const rel = 'coordination/secrets/scopes/' + scopeId + '.json';
  assertNoSymlinkEscape(checkout, rel);
  let working;
  try { working = JSON.parse(readFileSync(join(checkout, rel), 'utf8')); }
  catch { fail('Service scope missing.'); }
  if (!working || working.scope_id !== scope.scope_id || working.recipient_id !== scope.recipient_id
      || working.purpose !== scope.purpose || working.status !== scope.status) {
    fail('Service scope does not match pinned checkout.');
  }
  if (scope.recipient_id !== recipientId) fail('Service scope recipient mismatch.');
  return scope;
}

async function encryptSameRepo(opts, secret) {
  const checkout = realDir(requireOpt(opts, 'factory-checkout'));
  const recipient = loadPinnedCheckoutRecipient(checkout, opts);
  const recipientId = safeId(requireOpt(opts, 'recipient-id'), 'recipient id');
  const envelopeId = safeId(requireOpt(opts, 'envelope-id'), 'envelope id');
  const version = safeId(requireOpt(opts, 'version'), 'version');
  const replayPath = requireOpt(opts, 'replay-log');
  assertOutside(checkout, replayPath, 'Replay log');
  if (opts['signing-key']) {
    assertOutside(checkout, opts['signing-key'], 'Signing key');
    if (!opts['scope-id']) fail('Signed encrypt requires --scope-id.');
  } else if (opts['scope-id']) {
    fail('--scope-id requires --signing-key.');
  }
  const rel = envelopeRel(envelopeId);
  assertNoSymlinkEscape(checkout, 'coordination/secrets/envelopes');
  assertNoSymlinkEscape(checkout, rel + '.age');
  const envDirCheck = join(checkout, 'coordination/secrets/envelopes');
  if (existsSync(envDirCheck)) {
    for (const name of readdirSync(envDirCheck)) {
      if (lstatSync(join(envDirCheck, name)).isSymbolicLink()) fail('Symlink rejected.');
    }
  }
  const sourceCommit = String(git(checkout, ['rev-parse', 'HEAD'])).trim();
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) fail('Factory checkout HEAD is not a commit.');
  const boundScope = opts['signing-key'] ? loadPinnedCheckoutScope(checkout, sourceCommit, opts, recipientId) : null;
  const envDir = join(checkout, 'coordination/secrets/envelopes');
  mkdirSync(envDir, { recursive: true, mode: 0o755 });
  const cipherPath = join(envDir, envelopeId + '.age');
  const manifestPath = join(envDir, envelopeId + '.manifest.json');
  if (existsSync(cipherPath) || existsSync(manifestPath)) fail('Envelope already exists.');
  let replay = { schema: SCHEMA, ids: [] };
  if (existsSync(replayPath)) {
    replay = JSON.parse(readFileSync(replayPath, 'utf8'));
    if (!replay || !Array.isArray(replay.ids)) fail('Invalid replay log.');
    if (replay.ids.includes(envelopeId)) fail('Replayed envelope id.');
  }
  const ciphertext = runAge(['-r', recipient.recipient], secret);
  writeFileSync(cipherPath, ciphertext, { mode: 0o644 });
  const manifest = boundScope ? {
    schema: SIGNED_SCOPE_SCHEMA,
    envelope_id: envelopeId,
    ciphertext_sha256: sha256(ciphertext),
    recipient_sha256: recipient.sha256,
    source_commit: sourceCommit,
    version,
    scope_id: boundScope.scope_id,
    scope_recipient_id: boundScope.recipient_id,
    scope_purpose: boundScope.purpose,
    created_at: new Date().toISOString()
  } : {
    schema: SAME_REPO_SCHEMA,
    envelope_id: envelopeId,
    ciphertext_sha256: sha256(ciphertext),
    recipient_sha256: recipient.sha256,
    source_commit: sourceCommit,
    version,
    created_at: new Date().toISOString()
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });
  if (opts['signing-key']) signManifestFile(opts['signing-key'], manifestPath);
  replay.ids.push(envelopeId);
  writeFileSync(replayPath, JSON.stringify(replay, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({
    envelope_id: envelopeId,
    ciphertext_sha256: manifest.ciphertext_sha256,
    recipient_sha256: recipient.sha256,
    source_commit: sourceCommit,
    status: 'encrypted'
  }));
}

async function encryptHistorical(opts, secret) {
  const recipient = loadVerifiedRecipient(requireOpt(opts, 'recipient-file'));
  const envelopeId = safeId(requireOpt(opts, 'envelope-id'), 'envelope id');
  const sender = safeId(requireOpt(opts, 'sender'), 'sender');
  const version = safeId(requireOpt(opts, 'version'), 'version');
  const repo = realDir(requireOpt(opts, 'private-repo'));
  const envDir = join(repo, 'envelopes');
  mkdirSync(envDir, { recursive: true, mode: 0o700 });
  const cipherPath = join(envDir, envelopeId + '.age');
  const manifestPath = join(envDir, envelopeId + '.manifest.json');
  const replayPath = join(repo, 'replay.json');
  if (existsSync(cipherPath) || existsSync(manifestPath)) fail('Envelope already exists.');
  let replay = { schema: SCHEMA, ids: [] };
  if (existsSync(replayPath)) {
    replay = JSON.parse(readFileSync(replayPath, 'utf8'));
    if (!replay || !Array.isArray(replay.ids)) fail('Invalid replay log.');
    if (replay.ids.includes(envelopeId)) fail('Replayed envelope id.');
  }
  const ciphertext = runAge(['-r', recipient.recipient], secret);
  writeFileSync(cipherPath, ciphertext, { mode: 0o600 });
  const manifest = {
    schema: SCHEMA,
    envelope_id: envelopeId,
    ciphertext_sha256: sha256(ciphertext),
    recipient_sha256: recipient.sha256,
    sender,
    version,
    created_at: new Date().toISOString()
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  replay.ids.push(envelopeId);
  writeFileSync(replayPath, JSON.stringify(replay, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({
    envelope_id: envelopeId,
    ciphertext_sha256: manifest.ciphertext_sha256,
    recipient_sha256: recipient.sha256,
    status: 'encrypted'
  }));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2), {
    'recipient-file': 'str',
    'recipient-id': 'str',
    'envelope-id': 'str',
    'private-repo': 'str',
    'factory-checkout': 'str',
    'replay-log': 'str',
    sender: 'str',
    version: 'str',
    'signing-key': 'str',
    'scope-id': 'str'
  });
  const secret = await readStdin();
  if (!secret.length) fail('Empty stdin.');
  if (opts['factory-checkout']) return encryptSameRepo(opts, secret);
  return encryptHistorical(opts, secret);
}

main().catch(e => {
  console.error(e.safe ? e.message : 'Encrypt failed.');
  process.exitCode = 1;
});
