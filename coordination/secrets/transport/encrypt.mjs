#!/usr/bin/env node
import { mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import {
  SCHEMA, fail, sha256, loadVerifiedRecipient, parseArgs, requireOpt, safeId, runAge, realDir,
  git, assertNoSymlinkEscape, envelopeRel, assertOutside
} from './lib.mjs';

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', c => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', () => reject(new Error('Stdin failed.')));
  });
}

async function encryptSameRepo(opts, secret) {
  const checkout = realDir(requireOpt(opts, 'factory-checkout'));
  const recipient = loadVerifiedRecipient(requireOpt(opts, 'recipient-file'));
  const envelopeId = safeId(requireOpt(opts, 'envelope-id'), 'envelope id');
  const version = safeId(requireOpt(opts, 'version'), 'version');
  const replayPath = requireOpt(opts, 'replay-log');
  assertOutside(checkout, replayPath, 'Replay log');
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
  const manifest = {
    schema: 2,
    envelope_id: envelopeId,
    ciphertext_sha256: sha256(ciphertext),
    recipient_sha256: recipient.sha256,
    source_commit: sourceCommit,
    version,
    created_at: new Date().toISOString()
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });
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
    'envelope-id': 'str',
    'private-repo': 'str',
    'factory-checkout': 'str',
    'replay-log': 'str',
    sender: 'str',
    version: 'str'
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
