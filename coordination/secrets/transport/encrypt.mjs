#!/usr/bin/env node
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SCHEMA, fail, sha256, loadVerifiedRecipient, parseArgs, requireOpt, safeId, runAge, realDir
} from './lib.mjs';

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', c => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', () => reject(new Error('Stdin failed.')));
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2), {
    'recipient-file': 'str',
    'envelope-id': 'str',
    'private-repo': 'str',
    sender: 'str',
    version: 'str'
  });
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
  const secret = await readStdin();
  if (!secret.length) fail('Empty stdin.');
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

main().catch(e => {
  console.error(e.safe ? e.message : 'Encrypt failed.');
  process.exitCode = 1;
});
