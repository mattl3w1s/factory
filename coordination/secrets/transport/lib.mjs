import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { resolve, relative, sep, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

export const SCHEMA = 1;
export const SAME_REPO_SCHEMA = 2;
export const SIGNED_SCOPE_SCHEMA = 3;
export const SIGN_NAMESPACE = 'factory-envelope';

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

export function git(checkout, args, encoding = 'utf8') {
  const r = spawnSync('git', ['-C', checkout, ...args], { encoding, timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) fail('Git provenance check failed.');
  return r.stdout;
}

export function pinCommit(checkout, commit) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) fail('Pinned commit required.');
  const resolved = String(git(checkout, ['rev-parse', '--verify', commit + '^{commit}'])).trim();
  if (resolved !== commit) fail('Pinned commit mismatch.');
  return resolved;
}

function canon(path) {
  const full = resolve(path);
  try { return realpathSync(full); } catch {}
  try { return join(realpathSync(resolve(full, '..')), full.split(sep).at(-1)); } catch {}
  return full;
}

export function assertOutside(checkout, path, label) {
  const root = realDir(checkout);
  const target = canon(path);
  const rel = relative(root, target);
  if (rel === '' || (rel !== '..' && !rel.startsWith('..' + sep))) fail(label + ' must stay outside the checkout.');
}

export function gitShow(checkout, commit, relPath) {
  return git(checkout, ['show', commit + ':' + relPath], null);
}

export function envelopeRel(id) {
  return 'coordination/secrets/envelopes/' + safeId(id, 'envelope id');
}

export function signManifestFile(signingKey, manifestPath) {
  assertSafeFile(signingKey, 0o600);
  const r = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', signingKey, '-n', SIGN_NAMESPACE, manifestPath], {
    encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024
  });
  if (r.status !== 0) fail('Manifest signing failed.');
}

export function verifyManifestSignature({ allowedSigners, signerId, manifestBytes, signatureBytes }) {
  if (typeof signerId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(signerId)) fail('Invalid signer id.');
  assertSafeFile(allowedSigners, 0o600);
  const dir = mkdtempSync(join(tmpdir(), 'factory-sig-'));
  chmodSync(dir, 0o700);
  const sigPath = join(dir, 'manifest.sig');
  try {
    writeFileSync(sigPath, signatureBytes, { mode: 0o600 });
    const r = spawnSync('ssh-keygen', [
      '-Y', 'verify', '-f', allowedSigners, '-I', signerId, '-n', SIGN_NAMESPACE, '-s', sigPath
    ], { input: manifestBytes, encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024 });
    if (r.status !== 0) fail('Manifest signature rejected.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function scopeRel(scopeId) {
  return 'coordination/secrets/scopes/' + safeId(scopeId, 'scope id') + '.json';
}

export function loadPinnedScopeRecord(checkout, pin, scopeId) {
  const id = safeId(scopeId, 'scope id');
  const rel = scopeRel(id);
  let scope;
  try { scope = JSON.parse(Buffer.from(gitShow(checkout, pin, rel)).toString('utf8')); }
  catch { fail('Service scope missing.'); }
  if (!scope || typeof scope !== 'object') fail('Invalid service scope.');
  if (scope.scope_id !== id) fail('Service scope mismatch.');
  if (typeof scope.recipient_id !== 'string' || !scope.recipient_id) fail('Invalid service scope.');
  if (typeof scope.purpose !== 'string' || !scope.purpose) fail('Service scope purpose missing.');
  return scope;
}

export function assertAuthorizedScope(scope, recipientId) {
  if (scope.recipient_id !== recipientId) fail('Service scope recipient mismatch.');
  if (scope.status !== 'authorized') fail('Service scope is not authorized.');
  if (scope.purpose === 'synthetic-only') fail('Service scope purpose is not authorized.');
}

export function assertManifestScopeBinding(manifest) {
  if (!manifest || manifest.schema !== SIGNED_SCOPE_SCHEMA) fail('Signed manifest is missing scope binding.');
  safeId(manifest.scope_id, 'scope id');
  safeId(manifest.scope_recipient_id, 'recipient id');
  if (typeof manifest.scope_purpose !== 'string' || !manifest.scope_purpose) fail('Signed manifest is missing scope binding.');
  if (typeof manifest.source_commit !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.source_commit)) {
    fail('Signed manifest is missing source pin.');
  }
}

export function assertNoSymlinkEscape(checkout, relPath) {
  const root = realDir(checkout);
  let current = root;
  for (const part of relPath.split('/')) {
    current = resolve(current, part);
    const rel = relative(root, current);
    if (rel.startsWith('..')) fail('Path escape rejected.');
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) fail('Symlink rejected.');
    } catch (e) {
      if (e.code !== 'ENOENT') fail('Path check failed.');
    }
  }
}
