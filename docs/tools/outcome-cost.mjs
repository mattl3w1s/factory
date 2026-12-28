#!/usr/bin/env node
// Offline, read-only join of the usage ledger with a hydrated queue file.
// Usage: node docs/tools/outcome-cost.mjs --ledger FILE --queue FILE [--split ISO-TIME] | --self-test
// Both inputs are local metadata: indicative, not evidence. Prints ids and numbers
// (and the normalized split time) only. Unknown is null, never zero.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseLedger, report as usageReport } from './usage-report.mjs';

const FIELDS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];
const ROLES = ['I', 'R'];
const DONE = ['complete', 'promoted'];
const list = v => Array.isArray(v) ? v : [];
const add = values => {
  const sum = values.reduce((a, b) => a + b, 0);
  return Number.isSafeInteger(sum) ? sum : null;
};
// The same strict ISO rule as usage-report.
const time = v => { try { return Date.parse(usageReport('', v).split.at); } catch { return null; } };

function sessions(text) {
  const rows = [];
  let malformed = 0;
  for (const line of text.split('\n')) {
    const parsed = parseLedger(line);
    malformed += parsed.malformed;
    if (!parsed.records.length) continue;
    const end = time(JSON.parse(line).ended_at) ?? parsed.records[0].at;
    rows.push({ ...parsed.records[0], end });
  }
  return { rows, malformed };
}

// Work the queue says happened. Each needs a ledger session of that role whose
// time overlaps it; otherwise that session's usage is missing.
function queueWork(task) {
  const span = (role, record, end) => ({ role, from: time(record?.claim?.claimed_at) ?? time(end), to: time(end) });
  const work = [
    ...list(task.attempts).map(a => span('I', a, a?.submitted_at)),
    ...list(task.reviews).map(r => span('R', r, r?.reviewed_at)),
    ...list(task.history).filter(h => typeof h?.reason === 'string' && h.reason.startsWith('Blocked:')
      && ROLES.includes(h.agent_provenance?.role)).map(h => span(h.agent_provenance.role, null, h.date)),
  ];
  // coordination/promote.mjs merges without a model, so it has no session.
  if (task.promotion && task.promotion.provenance?.harness !== 'coordination/promote.mjs')
    work.push(span('R', task.promotion, task.promotion.promoted_at));
  if (ROLES.includes(task.claim?.role))
    work.push({ role: task.claim.role, from: time(task.claim.claimed_at), to: Infinity });
  return work;
}

function taskRow(task, mine) {
  const done = DONE.includes(task.status), work = queueWork(task);
  const stray = mine.filter(s => s.role === null).length;
  const roles = Object.fromEntries(ROLES.map(role => {
    const rows = mine.filter(s => s.role === role);
    let unrecorded = work.filter(w => w.role === role && !rows.some(s =>
      w.from !== null && w.to !== null && s.at !== null && s.at <= w.to && s.end >= w.from)).length;
    // An accepted task had both roles; a blocked one was worked on by somebody.
    if (!rows.length && !unrecorded && (done || (task.status === 'blocked' && !mine.length))) unrecorded = 1;
    const fields = Object.fromEntries(FIELDS.map(k => {
      const known = rows.map(s => s[k]).filter(v => v !== null);
      const missing = rows.length - known.length + unrecorded;
      const sum = known.length || (!rows.length && !unrecorded) ? add(known) : null;
      // A session without a role could belong to either side.
      return [k, { total: missing || stray ? null : sum, known_sum: sum, missing }];
    }));
    return [role, { sessions: rows.length, unrecorded_sessions: unrecorded, ...fields }];
  }));
  const verdict = task.reviews?.[0]?.verdict;
  const times = [...mine.map(s => s.at), ...work.map(w => w.from)].filter(t => t !== null);
  return {
    done, at: times.length ? Math.min(...times) : null, worked: mine.length > 0 || work.length > 0,
    reviewed: list(task.reviews).length > 0,
    public: { id: task.id, attempts: list(task.attempts).length,
      first_review_approved: verdict === 'approve' ? true
        : ['changes_required', 'block'].includes(verdict) ? false : null,
      unknown_role_sessions: stray, ...roles },
  };
}

function summary(rows) {
  const roles = Object.fromEntries(ROLES.map(role => [role, {
    sessions: add(rows.map(r => r.public[role].sessions)),
    unrecorded_sessions: add(rows.map(r => r.public[role].unrecorded_sessions)),
    ...Object.fromEntries(FIELDS.map(k => {
      const cells = rows.map(r => r.public[role][k]);
      const totals = cells.map(c => c.total).filter(v => v !== null);
      const known = cells.map(c => c.known_sum).filter(v => v !== null);
      const covered = totals.length ? add(totals) : null;
      return [k, {
        total: rows.length && totals.length === rows.length ? covered : null,
        known_sum: known.length ? add(known) : null,
        missing: add(cells.map(c => c.missing)),
        // Mean over only the tasks with a known total.
        per_task: { value: covered === null ? null : covered / totals.length, tasks: totals.length },
      }];
    })),
  }]));
  return {
    tasks: rows.length,
    tasks_with_unknown_usage: rows.filter(r => ROLES.some(role => FIELDS.some(k => r.public[role][k].total === null))).length,
    unknown_role_sessions: add(rows.map(r => r.public.unknown_role_sessions)),
    ...roles,
  };
}

function outcomes(rows) {
  const verdicts = rows.filter(r => r.reviewed).map(r => r.public.first_review_approved);
  const approved = verdicts.filter(v => v === true).length, unknown = verdicts.filter(v => v === null).length;
  return {
    first_review: { reviewed_tasks: verdicts.length, approved, unknown,
      rate: verdicts.length && !unknown ? approved / verdicts.length : null },
    attempts: add(rows.map(r => r.public.attempts)),
    completed: summary(rows.filter(r => r.done)),
    unfinished: summary(rows.filter(r => !r.done)),
  };
}

export function report(ledgerText, queue, split = null) {
  const tasks = queue?.tasks;
  if (!Array.isArray(tasks) || tasks.some(t => typeof t?.id !== 'string' || !/^F-[0-9]{1,12}$/.test(t.id))
    || new Set(tasks.map(t => t.id)).size !== tasks.length) throw new Error('invalid queue');
  if (tasks.some(t => t.archived)) throw new Error('the queue is not hydrated');
  const at = split === null ? null : time(split);
  if (split !== null && at === null) throw new Error('--split must be an ISO time with Z or an offset');
  const { rows: ledger, malformed } = sessions(ledgerText);
  const ids = new Set(tasks.map(t => t.id));
  const rows = tasks.map(t => taskRow(t, ledger.filter(s => s.task === t.id)))
    .filter(r => r.done || r.worked || r.public.I.unrecorded_sessions || r.public.R.unrecorded_sessions)
    .sort((a, b) => a.public.id.localeCompare(b.public.id, 'en', { numeric: true }));
  const bare = r => r.done && !r.public.I.sessions && !r.public.R.sessions && !r.public.unknown_role_sessions;
  const out = {
    indicative: true,
    ledger: { sessions: ledger.length, malformed_lines: malformed,
      unattributed_sessions: ledger.filter(s => s.task === null).length,
      unmatched_task_sessions: ledger.filter(s => s.task !== null && !ids.has(s.task)).length },
    ...outcomes(rows),
    completed_tasks: rows.filter(r => r.done && !bare(r)).map(r => r.public),
    completed_without_sessions: rows.filter(bare).map(r => r.public.id),
    unfinished_tasks: rows.filter(r => !r.done).map(r => r.public),
  };
  // A task stays whole: it is placed by its earliest known session or claim.
  if (at !== null) out.split = { at: new Date(at).toISOString(),
    before: outcomes(rows.filter(r => r.at !== null && r.at < at)),
    after: outcomes(rows.filter(r => r.at !== null && r.at >= at)),
    tasks_without_time: rows.filter(r => r.at === null).length };
  return out;
}

function selfTest() {
  const at = (h, m = 0) => `2026-01-0${h < 24 ? 1 : 2}T${String(h % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;
  const line = (task_id, role, hour, extra = {}) => JSON.stringify({ schema: 1, task_id, role,
    started_at: at(hour, 1), ended_at: at(hour, 50), input_tokens: 10, output_tokens: 1,
    cache_read_tokens: 0, cache_write_tokens: 2, ...extra });
  const claim = hour => ({ claimed_at: at(hour) });
  const attempt = hour => ({ claim: claim(hour), submitted_at: at(hour, 30) });
  const review = (hour, verdict) => ({ claim: claim(hour), reviewed_at: at(hour, 30), verdict });
  const script = { provenance: { harness: 'coordination/promote.mjs' } };
  const queue = { tasks: [
    // Rework, a failed session and a model-run promotion.
    { id: 'F-1', status: 'complete', attempts: [attempt(1), attempt(3)],
      reviews: [review(2, 'changes_required'), review(4, 'approve')], promotion: { claim: claim(5), promoted_at: at(5, 30) } },
    { id: 'F-2', status: 'promoted', attempts: [attempt(6)], reviews: [review(7, 'approve')], promotion: script },
    { id: 'F-3', status: 'complete', attempts: [attempt(8)], reviews: [review(9, 'approve')], promotion: script },
    { id: 'F-4', status: 'blocked', history: [{ reason: 'Blocked: SECRET', date: at(25, 30), agent_provenance: { role: 'I' } }] },
    { id: 'F-5', status: 'ready', title: 'SECRET' },
    { id: 'F-6', status: 'complete' },
  ] };
  const text = [line('F-1', 'I', 1), line('F-1', 'I', 1), line('F-1', 'R', 2), line('F-1', 'I', 3), line('F-1', 'R', 4),
    line('F-1', 'R', 5), line('F-2', 'I', 6), line('F-2', 'R', 7), line('F-3', 'I', 8, { input_tokens: null }),
    line('F-4', 'I', 25), line(null, 'I', 1), line('F-99', 'I', 1), '{SECRET', ''].join('\n');
  const out = report(text, queue, at(6));
  assert.ok(!JSON.stringify(out).includes('SECRET'));
  assert.deepEqual(out.ledger, { sessions: 12, malformed_lines: 1, unattributed_sessions: 1, unmatched_task_sessions: 1 });
  const row = id => out.completed_tasks.find(t => t.id === id);
  assert.equal(row('F-1').I.input_tokens.total, 30);
  assert.equal(row('F-1').R.input_tokens.total, 30);
  assert.equal(row('F-1').attempts, 2);
  assert.equal(row('F-1').first_review_approved, false);
  assert.equal(row('F-2').R.output_tokens.total, 1);
  assert.equal(row('F-2').I.cache_read_tokens.total, 0);
  assert.deepEqual(row('F-3').I.input_tokens, { total: null, known_sum: null, missing: 1 });
  assert.deepEqual(row('F-3').R.output_tokens, { total: null, known_sum: null, missing: 1 });
  assert.deepEqual(out.completed_without_sessions, ['F-6']);
  assert.deepEqual(out.unfinished_tasks.map(t => t.id), ['F-4']);
  assert.equal(out.unfinished.I.input_tokens.total, 10);
  assert.equal(out.unfinished.R.input_tokens.total, 0);
  assert.deepEqual(out.first_review, { reviewed_tasks: 3, approved: 2, unknown: 0, rate: 2 / 3 });
  assert.equal(out.attempts, 4);
  assert.equal(out.completed.tasks, 4);
  assert.equal(out.completed.tasks_with_unknown_usage, 2);
  assert.deepEqual(out.completed.I.input_tokens, { total: null, known_sum: 40, missing: 2, per_task: { value: 20, tasks: 2 } });
  assert.equal(out.split.before.completed.tasks, 1);
  assert.equal(out.split.after.completed.tasks, 2);
  assert.equal(out.split.after.unfinished.tasks, 1);
  assert.equal(out.split.tasks_without_time, 1);
  // A session outside the attempt's time does not cover it; a role-less session hides both totals.
  const one = { tasks: [queue.tasks[1]] };
  const late = report([line('F-2', 'I', 20), line('F-2', 'R', 7), line('F-2', null, 7)].join('\n'), one).completed_tasks[0];
  assert.deepEqual(late.I.input_tokens, { total: null, known_sum: 10, missing: 1 });
  assert.equal(late.R.input_tokens.total, null);
  assert.equal(late.unknown_role_sessions, 1);
  const active = report('', { tasks: [{ id: 'F-7', status: 'claimed', claim: { role: 'I', ...claim(1) } }] });
  assert.equal(active.unfinished.I.input_tokens.total, null);
  assert.equal(active.unfinished.I.unrecorded_sessions, 1);
  assert.equal(report('', { tasks: [] }).completed.I.input_tokens.total, null);
  assert.throws(() => report('', { tasks: [{ id: 'F-1', archived: {} }] }), /hydrated/);
  assert.throws(() => report('', { tasks: [{ id: 'SECRET' }] }), /invalid queue/);
  assert.throws(() => report('', { tasks: [] }, '2026-02-30T00:00:00Z'));
  const dir = mkdtempSync(join(tmpdir(), 'factory-outcome-cost-'));
  try {
    const ledger = join(dir, 'ledger.jsonl'), file = join(dir, 'queue.json'), bad = join(dir, 'bad.json');
    writeFileSync(ledger, text);
    writeFileSync(file, JSON.stringify(queue));
    writeFileSync(bad, 'SECRET');
    const run = args => spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { encoding: 'utf8' });
    assert.equal(JSON.parse(run(['--ledger', ledger, '--queue', file]).stdout).attempts, 4);
    for (const args of [[], ['--ledger', ledger, '--queue', bad], ['--ledger', join(dir, 'no'), '--queue', file],
      ['--ledger', ledger, '--queue', file, '--split', 'SECRET'], ['--SECRET']]) {
      const r = run(args);
      assert.equal(r.status, 1);
      assert.equal(r.stdout, '');
      assert.ok(!r.stderr.includes(dir) && !r.stderr.includes('SECRET'));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log('outcome-cost self-test passed');
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { ledger: { type: 'string' }, queue: { type: 'string' },
      split: { type: 'string' }, 'self-test': { type: 'boolean' } } }));
  } catch { throw new Error('invalid arguments'); }
  if (values['self-test']) return selfTest();
  if (!values.ledger || !values.queue) throw new Error('--ledger FILE and --queue FILE are required');
  let ledger, queue;
  try { ledger = readFileSync(values.ledger, 'utf8'); } catch { throw new Error('cannot read the ledger'); }
  try { queue = JSON.parse(readFileSync(values.queue, 'utf8')); } catch { throw new Error('cannot read the queue'); }
  console.log(JSON.stringify(report(ledger, queue, values.split ?? null), null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
