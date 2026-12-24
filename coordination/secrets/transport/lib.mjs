import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export const SCHEMA = 1;

export function fail(message) {
  const err = new Error(message);
  err.safe = true;
  throw err;
}

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function fingerprintRecipient(recipient) {
  if (typeof recipient !== 'string' || !/^age1[0-9a-z]+$/.test(recipient)) fail('Invalid recipient.');
  return sha256(recipient + '\n');
}

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail('Unreadable JSON.');
  }
}

export function assertSafeFile(path, mode) {
  let st;
  try { st = lstatSync(path); } catch { fail('Required file missing.'); }
  if (st.isSymbolicLink() || !st.isFile()) fail('Unexpected path type.');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) fail('Unexpected owner.');
  if ((st.mode & 0o777) !== mode) fail('Insecure permissions.');
  if (st.nlink !== 1) fail('Unexpected hard links.');
}

export function loadVerifiedRecipient(path) {
  const rec = readJson(path);
  if (!rec || typeof rec !== 'object') fail('Invalid recipient record.');
  if (rec.status !== 'verified') fail('Recipient is not verified.');
  if (typeof rec.recipient !== 'string' || typeof rec.sha256 !== 'string') fail('Invalid recipient record.');
  const fp = fingerprintRecipient(rec.recipient);
  if (fp !== rec.sha256) fail('Recipient fingerprint mismatch.');
  return rec;
}

export function parseArgs(argv, spec) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('--')) fail('Unexpected argument.');
    const key = a.slice(2);
    if (!(key in spec)) fail('Unknown option.');
    if (spec[key] === 'bool') { out[key] = true; continue; }
    const v = argv[++i];
    if (v == null || v.startsWith('--')) fail('Missing option value.');
    out[key] = v;
  }
  return out;
}

export function requireOpt(opts, key) {
  if (!opts[key]) fail('Missing --' + key + '.');
  return opts[key];
}

export function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(value)) fail('Invalid ' + label + '.');
  return value;
}

export function runAge(args, input) {
  const r = spawnSync('age', args, { input, encoding: null, timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) fail('Age operation failed.');
  return r.stdout;
}

export function realDir(path) {
  const full = resolve(path);
  let st;
  try { st = lstatSync(full); } catch { fail('Private path missing.'); }
  if (st.isSymbolicLink() || !st.isDirectory()) fail('Private path must be a directory.');
  return realpathSync(full);
}
