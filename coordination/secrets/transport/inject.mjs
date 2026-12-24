#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  SCHEMA, fail, sha256, parseArgs, requireOpt, safeId, assertSafeFile, readJson, runAge
} from './lib.mjs';

function main() {
  const opts = parseArgs(process.argv.slice(2), {
    identity: 'str',
    envelope: 'str',
    manifest: 'str',
    'replay-log': 'str',
    'expect-sender': 'str',
    'expect-version': 'str',
    'allow-env': 'str'
  });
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
  const allowEnv = opts['allow-env'];
  let child;
  try {
    if (allowEnv) {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(allowEnv)) fail('Invalid environment name.');
      const env = { ...process.env, [allowEnv]: plain.toString('utf8') };
      child = spawnSync(childArgv[0], childArgv.slice(1), { env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
    } else {
      child = spawnSync(childArgv[0], childArgv.slice(1), { input: plain, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
    }
  } finally {
    plain.fill(0);
  }
  if (!child || child.status !== 0) fail('Trusted child failed.');
  replay.ids.push(envelopeId);
  writeFileSync(replayPath, JSON.stringify(replay, null, 2) + '\n', { mode: 0o600 });
  if (child.stdout) process.stdout.write(child.stdout);
  console.error(JSON.stringify({ envelope_id: envelopeId, status: 'injected' }));
}

try { main(); } catch (e) {
  console.error(e.safe ? e.message : 'Inject failed.');
  process.exitCode = 1;
}
