#!/usr/bin/env node
// Offline, read-only summary of the usage ledger written by claude-usage-shim.mjs.
// Usage: node docs/tools/usage-report.mjs --ledger FILE [--split ISO-TIME] | --self-test
// The ledger is worker-writable local telemetry: indicative, not evidence.
// Only validated task ids, roles and counts are printed. Unknown is null, never zero.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const METRICS = ['num_turns', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];
const count = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const ISO = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
function time(v) {
  const m = typeof v === 'string' ? ISO.exec(v) : null;
  if (!m) return null;
  // Date.parse rolls impossible days (02-30) into the next month; reject them.
  const day = Date.parse(m[1]);
  if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== m[1]) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

export function parseLedger(text) {
  const records = [];
  let malformed = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let v = null;
    try { v = JSON.parse(line); } catch {}
    if (v?.schema !== 1) { malformed++; continue; }
    records.push({
      task: typeof v.task_id === 'string' && /^F-[0-9]{1,12}$/.test(v.task_id) ? v.task_id : null,
      role: v.role === 'I' || v.role === 'R' ? v.role : null,
      at: time(v.started_at) ?? time(v.ended_at),
      error: v.is_error === true || (Number.isSafeInteger(v.exit_status) && v.exit_status !== 0) ? true
        : v.is_error === false && v.exit_status === 0 ? false : null,
      ...Object.fromEntries(METRICS.map(k => [k, count(v[k])])),
    });
  }
  return { records, malformed };
}

// `total` is null unless every session has the value; `known_sum` is a lower bound.
function metric(values) {
  const known = values.filter(v => v !== null);
  const sum = known.length ? count(known.reduce((a, b) => a + b, 0)) : null;
  const missing = values.length - known.length;
  return { total: missing ? null : sum, known_sum: sum, missing };
}
const totals = records => ({
  sessions: records.length,
  ...Object.fromEntries(METRICS.map(k => [k, metric(records.map(r => r[k]))])),
  errors: metric(records.map(r => r.error === null ? null : Number(r.error))),
});

// Ratios of sums over only the sessions that have every field used; `sessions` is how many those are.
function ratio(records, numerator, parts) {
  const rows = records.filter(r => [numerator, ...parts].every(k => r[k] !== null));
  const sum = keys => count(rows.reduce((a, r) => a + keys.reduce((b, k) => b + r[k], 0), 0));
  const top = sum([numerator]), bottom = sum(parts);
  return { value: top !== null && bottom > 0 ? top / bottom : null, sessions: rows.length };
}
const derived = records => ({
  cache_read_share: ratio(records, 'cache_read_tokens', ['input_tokens', 'cache_read_tokens', 'cache_write_tokens']),
  per_turn: Object.fromEntries(METRICS.filter(k => k !== 'num_turns').map(k => [k, ratio(records, k, ['num_turns'])])),
});

function groups(records, keys, extra = () => ({})) {
  const map = new Map();
  for (const r of records) {
    const values = keys.map(k => r[k] ?? (k === 'task' ? 'unattributed' : 'unknown'));
    const key = values.join(' ');
    if (!map.has(key)) map.set(key, { values, rows: [] });
    map.get(key).rows.push(r);
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
    .map(([, { values, rows }]) =>
      ({ ...Object.fromEntries(keys.map((k, i) => [k, values[i]])), ...totals(rows), ...extra(rows) }));
}

function side(records) {
  const withMeans = t => ({ ...t, per_session: Object.fromEntries([...METRICS, 'errors']
    .map(k => [k, t.sessions && t[k].total !== null ? t[k].total / t.sessions : null])) });
  return { ...withMeans(totals(records)), roles: groups(records, ['role'], derived).map(withMeans) };
}

export function report(text, split = null) {
  const { records, malformed } = parseLedger(text);
  const out = { indicative: true, records: records.length, malformed_lines: malformed,
    groups: groups(records, ['task', 'role']), roles: groups(records, ['role'], derived) };
  if (split !== null) {
    const at = time(split);
    if (at === null) throw new Error('--split must be an ISO time with Z or an offset');
    out.split = { at: new Date(at).toISOString(),
      before: side(records.filter(r => r.at !== null && r.at < at)),
      after: side(records.filter(r => r.at !== null && r.at >= at)),
      sessions_without_time: records.filter(r => r.at === null).length };
  }
  return out;
}

function selfTest() {
  const row = extra => JSON.stringify({ schema: 1, task_id: 'F-1', role: 'I', started_at: '2026-01-01T00:00:00.000Z',
    exit_status: 0, is_error: false, num_turns: 2, input_tokens: 10, output_tokens: 3,
    cache_read_tokens: 0, cache_write_tokens: 4, ...extra });
  const text = [row(), row({ started_at: '2026-01-03T00:00:00.000Z', is_error: true }),
    row({ task_id: null, role: 'R', input_tokens: null, is_error: null }),
    row({ task_id: 'SECRET\u001b', role: 'SECRET', started_at: null, num_turns: -1 }),
    '{broken', '[]', 'null', '{"schema":2}', ''].join('\n');
  const out = report(text, '2026-01-02T00:00:00Z');
  assert.equal(out.records, 4);
  assert.equal(out.malformed_lines, 4);
  assert.ok(!JSON.stringify(out).includes('SECRET'));
  const find = (task, role) => out.groups.find(g => g.task === task && g.role === role);
  const main = find('F-1', 'I');
  assert.equal(main.sessions, 2);
  assert.equal(main.input_tokens.total, 20);
  assert.equal(main.cache_read_tokens.total, 0);
  assert.equal(main.errors.total, 1);
  const open = find('unattributed', 'R');
  assert.deepEqual(open.input_tokens, { total: null, known_sum: null, missing: 1 });
  assert.equal(open.errors.total, null);
  assert.equal(find('unattributed', 'unknown').num_turns.total, null);
  assert.equal(out.split.before.sessions, 2);
  assert.equal(out.split.after.sessions, 1);
  assert.equal(out.split.sessions_without_time, 1);
  assert.deepEqual(out.split.before.input_tokens, { total: null, known_sum: 10, missing: 1 });
  assert.equal(out.split.before.per_session.input_tokens, null);
  assert.equal(out.split.after.per_session.input_tokens, 10);
  const role = (list, name) => list.find(g => g.role === name);
  assert.deepEqual(role(out.roles, 'I').cache_read_share, { value: 0, sessions: 2 });
  assert.deepEqual(role(out.roles, 'I').per_turn.input_tokens, { value: 5, sessions: 2 });
  assert.deepEqual(role(out.roles, 'R').cache_read_share, { value: null, sessions: 0 });
  assert.deepEqual(role(out.roles, 'R').per_turn.input_tokens, { value: null, sessions: 0 });
  assert.deepEqual(role(out.roles, 'R').per_turn.output_tokens, { value: 1.5, sessions: 1 });
  assert.deepEqual(role(out.roles, 'unknown').per_turn.output_tokens, { value: null, sessions: 0 });
  assert.deepEqual(role(out.split.before.roles, 'R').per_turn.cache_write_tokens, { value: 2, sessions: 1 });
  assert.deepEqual(role(out.split.after.roles, 'I').cache_read_share, { value: 0, sessions: 1 });
  // Partial coverage uses only complete sessions; zero turns or an empty prompt give unknown.
  const mixed = report([row({ input_tokens: 2, cache_read_tokens: 6, cache_write_tokens: 2 }),
    row({ cache_read_tokens: null, num_turns: 8 })].join('\n')).roles[0];
  assert.deepEqual(mixed.cache_read_share, { value: 0.6, sessions: 1 });
  assert.deepEqual(mixed.per_turn.cache_read_tokens, { value: 3, sessions: 1 });
  assert.deepEqual(mixed.per_turn.input_tokens, { value: 1.2, sessions: 2 });
  const zero = report(row({ num_turns: 0, input_tokens: 0, cache_write_tokens: 0 })).roles[0];
  assert.deepEqual(zero.cache_read_share, { value: null, sessions: 1 });
  assert.deepEqual(zero.per_turn.output_tokens, { value: null, sessions: 1 });
  const empty = report('', '2026-01-02T00:00:00+01:00').split.after;
  assert.equal(empty.sessions, 0);
  assert.equal(empty.input_tokens.total, null);
  for (const bad of ['yesterday', '2026-01-02', '2026-02-30T00:00:00Z', '2026-01-02T00:00:00']) {
    assert.throws(() => report('', bad));
  }
  const dir = mkdtempSync(join(tmpdir(), 'factory-usage-report-'));
  try {
    const ledger = join(dir, 'ledger.jsonl');
    writeFileSync(ledger, text);
    const run = args => spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { encoding: 'utf8' });
    assert.equal(JSON.parse(run(['--ledger', ledger]).stdout).records, 4);
    assert.equal(readFileSync(ledger, 'utf8'), text);
    for (const args of [[], ['--ledger', join(dir, 'missing')], ['--ledger', ledger, '--split', 'x']]) {
      const r = run(args);
      assert.equal(r.status, 1);
      assert.equal(r.stdout, '');
      assert.ok(!r.stderr.includes(dir));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log('usage-report self-test passed');
}

function main() {
  const { values } = parseArgs({ options: { ledger: { type: 'string' }, split: { type: 'string' },
    'self-test': { type: 'boolean' } } });
  if (values['self-test']) return selfTest();
  if (!values.ledger) throw new Error('--ledger FILE is required');
  let text;
  try { text = readFileSync(values.ledger, 'utf8'); } catch { throw new Error('cannot read the ledger'); }
  console.log(JSON.stringify(report(text, values.split ?? null), null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
