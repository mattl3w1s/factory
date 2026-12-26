// Offline, read-only projection of an approved F-157 terminal receipt.
// Syntax: node docs/tools/runtime-receipt-public.mjs RECEIPT APPROVED_JOB_ID --omit-artifact|--publish-artifact
// Approval is supplied explicitly by the local operator, never inferred from receipt content.
// The output is a projection of a stored status, not a fresh oracle or artifact verification.
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const LIMIT = 4096;
const JOB_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const COMMON = ['jobId', 'status', 'category'];

function reject() {
  // Never echo input, filenames, exception messages, or raw receipt values.
  throw new Error('receipt_not_publishable');
}

function readBounded(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > LIMIT) reject();
    const buffer = Buffer.alloc(LIMIT + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count > LIMIT) reject();
    return buffer.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every(key => Object.hasOwn(value, key) && typeof value[key] === 'string');
}

function parseReceipt(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > LIMIT) reject();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value = JSON.parse(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) reject();
  // JSON.parse normally discards duplicate fields. Count lexical keys in this
  // flat, string-only receipt instead of accepting ambiguous overwritten keys.
  let keys = 0;
  for (const match of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"/g)) {
    if (/^\s*:/.test(text.slice(match.index + match[0].length))) keys++;
  }
  if (keys !== Object.keys(value).length) reject();
  return value;
}

export function projectReceipt(bytes, approvedJobId, publishArtifact) {
  try {
    if (typeof approvedJobId !== 'string' || !JOB_ID.test(approvedJobId) ||
        typeof publishArtifact !== 'boolean') reject();
    const receipt = parseReceipt(bytes);
    if (receipt.jobId !== approvedJobId) reject();
    if (receipt.status === 'verified' &&
        ['verified_patch', 'verified_mock_patch'].includes(receipt.category)) {
      if (!exactFields(receipt, [...COMMON, 'patchDigest', 'artifact']) ||
          !DIGEST.test(receipt.patchDigest) || /^0+$/.test(receipt.patchDigest) ||
          receipt.artifact !== 'job:' + approvedJobId + '/candidate') reject();
      return { jobId: approvedJobId, status: 'verified', category: receipt.category,
        ...(publishArtifact ? { patchDigest: receipt.patchDigest, artifact: receipt.artifact } : {}) };
    }
    if (!exactFields(receipt, COMMON)) reject();
    if (receipt.status === 'failed' &&
        ['local_execution_failed', 'factory_run_failed'].includes(receipt.category)) {
      return { jobId: approvedJobId, status: 'failed', category: receipt.category };
    }
    if (receipt.status === 'cancelled' && receipt.category === 'cancelled_before_start') {
      return { jobId: approvedJobId, status: 'cancelled', category: 'cancelled_before_start' };
    }
    // Reject duplicate/running/interrupted and other nonterminal stdout statuses.
    reject();
  } catch {
    reject();
  }
}

function selfTest() {
  const id = 'synthetic-job';
  const success = { jobId: id, status: 'verified', category: 'verified_patch',
    patchDigest: 'a'.repeat(64), artifact: 'job:' + id + '/candidate' };
  const status = { jobId: id, status: 'verified', category: 'verified_patch' };
  const bytes = value => Buffer.from(JSON.stringify(value));
  let checks = 0;
  const check = f => { f(); checks++; };
  check(() => assert.deepEqual(projectReceipt(bytes(success), id, true), success));
  check(() => assert.deepEqual(projectReceipt(bytes(success), id, false), status));
  check(() => assert.deepEqual(projectReceipt(bytes({ ...success, category: 'verified_mock_patch' }), id, false),
    { ...status, category: 'verified_mock_patch' }));
  for (const [state, category] of [
    ['failed', 'local_execution_failed'], ['failed', 'factory_run_failed'], ['cancelled', 'cancelled_before_start']
  ]) {
    const terminal = { jobId: id, status: state, category };
    check(() => assert.deepEqual(projectReceipt(bytes(terminal), id, true), terminal));
  }
  check(() => assert.equal(JSON.stringify(projectReceipt(bytes(success), id, true)),
    JSON.stringify(projectReceipt(Buffer.from(JSON.stringify(success, null, 2) + '\n'), id, true))));
  for (const bad of [
    { ...success, status: 'interrupted' },
    { ...success, status: 'rejected', category: 'interrupted_or_running' },
    { ...success, status: 'unknown' }, { jobId: id, status: 'verified' },
    { ...success, status: 'failed' }, { ...success, category: 'unknown' },
    { ...success, rawLog: 'private-value' }, { ...success, prompt: 'private-value' },
    { ...success, patchDigest: null }, { ...success, patchDigest: '0'.repeat(64) },
    { ...success, patchDigest: 'A'.repeat(64) }, { ...success, patchDigest: 'a' },
    { ...success, artifact: '/private/value' }, { ...success, artifact: 'job:other/candidate' },
    { ...success, jobId: 'other' }, { ...success, jobId: null },
    { jobId: id, status: 'failed', category: 'factory_run_failed', patchDigest: success.patchDigest },
    null, [], 'private-value'
  ]) check(() => assert.throws(() => projectReceipt(bytes(bad), id, false), /^Error: receipt_not_publishable$/));
  for (const bad of ['{', 'null\n', '{"jobId":"extra",' + JSON.stringify(success).slice(1),
    JSON.stringify(success) + ' '.repeat(LIMIT)]) {
    check(() => assert.throws(() => projectReceipt(Buffer.from(bad), id, true), /^Error: receipt_not_publishable$/));
  }
  check(() => assert.throws(() => projectReceipt(Buffer.from([0xff]), id, true), /^Error: receipt_not_publishable$/));
  for (const [approved, publish] of [[undefined, true], ['../invalid', true], [id, undefined], [id, 'true']]) {
    check(() => assert.throws(() => projectReceipt(bytes(success), approved, publish), /^Error: receipt_not_publishable$/));
  }
  const root = mkdtempSync(join(tmpdir(), 'factory-receipt-test-'));
  try {
    const file = join(root, 'receipt.json');
    const invalid = join(root, 'invalid.json');
    const link = join(root, 'link');
    writeFileSync(file, bytes(success), { mode: 0o600 });
    writeFileSync(invalid, bytes({ ...success, secret: 'private-value' }), { mode: 0o600 });
    symlinkSync(file, link);
    const run = (...args) => spawnSync(process.execPath, [process.argv[1], ...args], { encoding: 'utf8' });
    check(() => {
      const result = run(file, id, '--omit-artifact');
      assert.equal(result.status, 0);
      assert.deepEqual(JSON.parse(result.stdout), status);
      assert.equal(result.stderr, '');
    });
    for (const args of [[invalid, id, '--publish-artifact'], [link, id, '--omit-artifact'],
      [root, id, '--omit-artifact'], [file, id], [file, 'other', '--publish-artifact']]) {
      check(() => {
        const result = run(...args);
        assert.equal(result.status, 1);
        assert.deepEqual(JSON.parse(result.stdout), { status: 'rejected', category: 'receipt_not_publishable' });
        assert.equal(result.stderr, '');
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ passed: checks }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--self-test') {
    selfTest();
  } else {
    try {
      if (args.length !== 3 || !['--omit-artifact', '--publish-artifact'].includes(args[2])) reject();
      console.log(JSON.stringify(projectReceipt(readBounded(args[0]), args[1], args[2] === '--publish-artifact')));
    } catch {
      console.log(JSON.stringify({ status: 'rejected', category: 'receipt_not_publishable' }));
      process.exitCode = 1;
    }
  }
}
