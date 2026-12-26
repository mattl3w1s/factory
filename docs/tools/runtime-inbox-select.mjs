// Offline predispatch selection only. The operator supplies an exact clean
// Factory commit and a private bridge registry/state directory. The public-safe
// inbox is coordination/runtime/inbox/ (direct regular *.json blobs only).
// Usage: node docs/tools/runtime-inbox-select.mjs FACTORY_TREE PIN PRIVATE_REGISTRY PRIVATE_STATE_DIR
// A selected blob SHA + raw-byte SHA256 permit the operator to retrieve and
// check the exact descriptor without trusting a mutable working-tree filename.
// Selection is advisory: it never reserves, dispatches, publishes or executes a job.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const INBOX = 'coordination/runtime/inbox';
const MAX_ENTRIES = 128;
const MAX_DESCRIPTOR = 8192;
const MAX_REGISTRY = 131072;
const hex = (v, n) => typeof v === 'string' && v.length === n && /^[a-f0-9]+$/.test(v);
const alias = v => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(v);
const obj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const fields = (v, names) => obj(v) && Object.keys(v).length === names.length && names.every(n => Object.hasOwn(v, n));
const keys = ['version', 'id', 'project', 'commit', 'recipe', 'context', 'timeout', 'adapter', 'expiresAt'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
class Rejected extends Error {}
function need(ok, category) { if (!ok) throw new Rejected(category); }
function inside(root, target) {
  const p = relative(root, target);
  return p === '' || (!isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep));
}
function git(root, args, maxBuffer = 256 * 1024, absentOK = false) {
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
  // Never consult replacement objects or lazily fetch missing partial-clone
  // objects. Disable fsmonitor commands during the clean-checkout preflight.
  Object.assign(env, { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=never', '-c', 'protocol.ssh.allow=never',
    '-c', 'protocol.http.allow=never', '-c', 'protocol.https.allow=never', '-c', 'protocol.ext.allow=never', ...args],
    { cwd: root, env, timeout: 10000, maxBuffer });
  if (absentOK && r.status === 1 && !r.error && r.stdout.length === 0) return r.stdout;
  need(r.status === 0 && !r.error, 'git_preflight_failed');
  return r.stdout;
}
// Git's working-tree cleanliness refresh can run external clean/process
// filters and recurse into submodule repositories. Refuse those mechanisms
// before triggering status, including filter config inherited from the
// system/global config. Query names only (not private configuration values).
// The operator must use a dedicated clean checkout without these mechanisms.
function rejectExecutableStatus(root, pin) {
  const configured = git(root, ['config', '--null', '--name-only', '--get-regexp', '^filter[.]'], 256 * 1024, true);
  need(configured.length === 0, 'unsupported_git_filter_config');
  const tree = git(root, ['ls-tree', '-r', '-z', pin]).toString('utf8').split('\0');
  const index = git(root, ['ls-files', '--stage', '-z']).toString('utf8').split('\0');
  need(![...tree, ...index].some(entry => entry.startsWith('160000 ')), 'unsupported_git_submodule');
}
function privateFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    need(s.isFile() && s.uid === process.getuid() && (s.mode & 0o077) === 0 && s.size <= MAX_REGISTRY, 'private_registry_required');
    const data = Buffer.alloc(MAX_REGISTRY + 1);
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (!n) break;
      offset += n;
    }
    need(offset <= MAX_REGISTRY, 'private_registry_required');
    return data.subarray(0, offset);
  } finally { closeSync(fd); }
}
function parse(bytes, category) {
  try { return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }; }
  catch { throw new Rejected(category); }
}
// JSON.parse is intentionally not enough for registry authority; reject
// repeated decoded member names at every object level. The input has already
// passed JSON.parse, so lexical strings and structural delimiters suffice.
function uniqueObjectKeys(text) {
  const stack = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gs)) {
    const t = token[0];
    if (t === '{') stack.push(new Set());
    else if (t === '[') stack.push(null);
    else if (t === '}' || t === ']') stack.pop();
    else if (/^\s*:/.test(text.slice(token.index + t.length))) {
      const members = stack.at(-1);
      const key = JSON.parse(t);
      need(members instanceof Set && !members.has(key), 'invalid_registry');
      members.add(key);
    }
  }
}
function descriptor(bytes, now) {
  const { value: j, text } = parse(bytes, 'invalid_descriptor');
  need(fields(j, keys) && j.version === 1 && alias(j.id) && alias(j.project) && alias(j.recipe) &&
    hex(j.commit, 40) && ['minimal', 'graph', 'focused'].includes(j.context) &&
    ['mock', 'claude'].includes(j.adapter) && Number.isInteger(j.timeout) && j.timeout >= 1 && j.timeout <= 600,
    'invalid_descriptor');
  // The schema is flat. Enumerate quoted lexical tokens followed by a colon,
  // decoding escapes, to reject duplicate keys rather than silently taking
  // JSON.parse's last value. Quoted value strings are consumed as whole tokens.
  const seen = [...text.matchAll(/"(?:[^"\\]|\\.)*"/gs)]
    .filter(m => /^\s*:/.test(text.slice(m.index + m[0].length))).map(m => JSON.parse(m[0]));
  need(seen.length === keys.length && new Set(seen).size === keys.length, 'invalid_descriptor');
  const expiry = new Date(j.expiresAt);
  need(typeof j.expiresAt === 'string' && Number.isFinite(+expiry) &&
    expiry.toISOString() === j.expiresAt && +expiry > now, 'stale_descriptor');
  return j;
}
function reserved(state, id) {
  try { lstatSync(join(state, id)); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

export function selectInbox({ root, pin, registryPath, statePath, now = Date.now() }) {
  try {
    need(hex(pin, 40) && Number.isFinite(now), 'invalid_pin');
    root = realpathSync(root);
    const g = (args, maxBuffer) => git(root, args, maxBuffer);
    need(g(['rev-parse', '--show-toplevel']).toString().trim() === root &&
      g(['rev-parse', 'HEAD']).toString().trim() === pin &&
      g(['cat-file', '-t', pin]).toString().trim() === 'commit', 'checkout_not_clean_at_pin');
    rejectExecutableStatus(root, pin);
    need(g(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']).length === 0,
      'checkout_not_clean_at_pin');
    registryPath = resolve(registryPath);
    statePath = resolve(statePath);
    const state = realpathSync(statePath), rs = lstatSync(statePath);
    need(rs.isDirectory() && rs.uid === process.getuid() && (rs.mode & 0o077) === 0 &&
      !inside(root, state) && !inside(root, realpathSync(registryPath)), 'private_paths_required');
    const { value: registry, text: registryText } = parse(privateFile(registryPath), 'invalid_registry');
    uniqueObjectKeys(registryText);
    need(obj(registry) && obj(registry.jobs), 'invalid_registry');

    // To distinguish absent from non-directory/symlink inbox, walk only the
    // exact designated path. No untrusted path components reach Git arguments.
    const top = g(['ls-tree', '-z', pin, '--', INBOX]).toString('utf8');
    if (!top) return { status: 'idle', category: 'no_eligible_job', pin };
    need(/^040000 tree [a-f0-9]{40}\tcoordination\/runtime\/inbox\0$/.test(top), 'invalid_inbox_tree');
    const entries = g(['ls-tree', '-z', '-l', pin + ':' + INBOX]).toString('utf8').split('\0').filter(Boolean);
    need(entries.length <= MAX_ENTRIES, 'inbox_limit');
    const jobs = new Map();
    for (const line of entries) {
      const m = /^100644 blob ([a-f0-9]{40}) +([0-9]+)\t[a-z0-9][a-z0-9_-]{0,79}\.json$/.exec(line);
      need(m && Number(m[2]) > 0 && Number(m[2]) <= MAX_DESCRIPTOR, 'invalid_inbox_entry');
      const blob = m[1];
      const bytes = g(['cat-file', 'blob', blob], MAX_DESCRIPTOR + 1);
      need(bytes.length === Number(m[2]) && bytes.length <= MAX_DESCRIPTOR, 'invalid_inbox_entry');
      const d = descriptor(bytes, now), digest = sha(bytes);
      const prior = jobs.get(d.id);
      need(!prior || prior.digest === digest, 'conflicting_job_id');
      jobs.set(d.id, { digest, blob });
    }
    // Validate the entire bounded inbox before selecting; ordering is bytewise
    // job ID order (ASCII schema), not filesystem order, timestamp or locale.
    for (const id of [...jobs.keys()].sort()) {
      const j = jobs.get(id);
      if (!Object.hasOwn(registry.jobs, id)) continue;
      const approval = registry.jobs[id];
      if (!fields(approval, ['sha256', 'cancelled']) || !hex(approval.sha256, 64) ||
        typeof approval.cancelled !== 'boolean' || approval.cancelled || approval.sha256 !== j.digest || reserved(state, id)) continue;
      return { status: 'selected', category: 'locally_approved', pin, jobId: id, descriptorSha256: j.digest, blobSha: j.blob };
    }
    return { status: 'idle', category: 'no_eligible_job', pin };
  } catch (e) {
    return { status: 'rejected', category: e instanceof Rejected ? e.message : 'local_preflight_failed' };
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const result = args.length === 4 ? selectInbox({ root: args[0], pin: args[1], registryPath: args[2], statePath: args[3] }) :
    { status: 'rejected', category: 'expected_tree_pin_registry_state' };
  console.log(JSON.stringify(result));
  if (result.status === 'rejected') process.exitCode = 1;
}
