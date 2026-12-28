#!/usr/bin/env node
// Offline check of how well focusPlan and contextHint predict the files a completed
// code task changed. No model calls. Unknown values are null, never zero.
// Usage: node docs/tools/focus-eval.mjs [--self-test]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextHint, focusPlan, indexRepo } from '../../src/graph.mjs';

const TASKS = 'coordination/archive/tasks';
const PREDICTORS = {
  focusPlan: (graph, prompt) => focusPlan(graph, prompt).files.map(f => f.path),
  contextHint: (graph, prompt) => contextHint(graph, prompt)
};
const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
const round = n => n === null ? null : Math.round(n * 1000) / 1000;
const ratio = (a, b) => b ? a / b : null;

function score(selected, targets) {
  const hits = selected.filter(p => targets.has(p)).length;
  return { hits, selected: selected.length, targets: targets.size,
    recall: round(ratio(hits, targets.size)), precision: round(ratio(hits, selected.length)) };
}

// mean_* averages tasks; pooled_* divides summed counts. A task that selected
// nothing has no precision and is left out of mean_precision.
function summarize(scores) {
  const sum = key => scores.reduce((n, s) => n + s[key], 0);
  const mean = key => {
    const known = scores.map(s => ratio(s.hits, s[key])).filter(v => v !== null);
    return round(ratio(known.reduce((a, b) => a + b, 0), known.length));
  };
  return { tasks: scores.length, mean_recall: mean('targets'), mean_precision: mean('selected'),
    precision_unknown_tasks: scores.filter(s => !s.selected).length,
    pooled_recall: round(ratio(sum('hits'), sum('targets'))),
    pooled_precision: round(ratio(sum('hits'), sum('selected'))) };
}

// The promoted candidate if one is identifiable, otherwise the latest recorded one.
function candidateOf(task) {
  const all = (task.attempts || []).map(a => a?.candidate).filter(Boolean);
  return all.findLast(c => c.head_sha && c.head_sha === task.promotion?.reviewed_head) ?? all.at(-1);
}

export function evaluate(repo) {
  const root = mkdtempSync(join(tmpdir(), 'factory-focus-eval-'));
  try {
    const checkout = join(root, 'checkout');
    execFileSync('git', ['clone', '-q', '--shared', '--no-checkout', repo, checkout], { stdio: 'pipe' });
    const tasks = [], skipped = [], indexed = new Map();
    let ignored = 0;
    for (const name of readdirSync(join(repo, TASKS)).filter(f => f.endsWith('.json')).sort()) {
      const skip = reason => skipped.push({ id: name.slice(0, -5), reason });
      let task;
      try { task = JSON.parse(readFileSync(join(repo, TASKS, name), 'utf8')); } catch { skip('unreadable-record'); continue; }
      if (task?.kind !== 'code' || task.status !== 'complete') { ignored++; continue; }
      const candidate = candidateOf(task);
      if (!candidate) { skip('no-candidate'); continue; }
      const { base_sha: base, changed_paths: changed } = candidate;
      if (!/^[0-9a-f]{40}$/.test(base || '')) { skip('no-recorded-base'); continue; }
      if (!Array.isArray(changed) || !changed.length) { skip('no-recorded-changed-paths'); continue; }
      if (!indexed.has(base)) {
        try {
          git(checkout, 'checkout', '-q', '-f', '--detach', base);
          indexed.set(base, { graph: indexRepo(checkout), tracked: new Set(git(checkout, 'ls-files', '-z').split('\0')) });
        } catch { indexed.set(base, null); }
      }
      if (!indexed.get(base)) { skip('base-unavailable'); continue; }
      const { graph, tracked } = indexed.get(base);
      const targets = new Set(changed.filter(p => tracked.has(p)));
      if (!targets.size) { skip('no-changed-file-existed-at-base'); continue; }
      const prompt = [task.title, ...[task.acceptance].flat()].filter(Boolean).join('\n');
      const row = { id: task.id, base_sha: base, changed_at_base: targets.size,
        changed_new: new Set(changed).size - targets.size,
        text_names_a_target: [...targets].some(p => prompt.includes(p)) };
      for (const [key, predict] of Object.entries(PREDICTORS)) row[key] = score(predict(graph, prompt), targets);
      tasks.push(row);
    }
    const overall = rows => Object.fromEntries(Object.keys(PREDICTORS).map(k => [k, summarize(rows.map(r => r[k]))]));
    const reasons = {};
    for (const { reason } of skipped) reasons[reason] = (reasons[reason] || 0) + 1;
    return {
      evaluated: tasks.length, skipped_count: skipped.length, skipped_reasons: reasons,
      records_not_completed_code: ignored,
      overall: overall(tasks),
      text_names_a_target: overall(tasks.filter(t => t.text_names_a_target)),
      text_names_no_target: overall(tasks.filter(t => !t.text_names_a_target)),
      tasks, skipped
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function selfTest() {
  const repo = mkdtempSync(join(tmpdir(), 'factory-focus-eval-fixture-'));
  try {
    const put = (path, text) => writeFileSync(join(repo, path), text);
    mkdirSync(join(repo, 'src'));
    mkdirSync(join(repo, TASKS), { recursive: true });
    put('src/alpha.mjs', "import './beta.mjs';\n");
    put('src/beta.mjs', 'export const b = 1;\n');
    put('src/gamma.mjs', 'export const g = 1;\n');
    git(repo, 'init', '-q');
    git(repo, 'add', 'src');
    git(repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
    const base = git(repo, 'rev-parse', 'HEAD').trim();
    const task = (id, title, candidates, extra = {}) => put(`${TASKS}/${id}.json`, JSON.stringify({
      id, title, kind: 'code', status: 'complete', acceptance: [],
      attempts: candidates.map(candidate => ({ candidate })), ...extra }));
    const cand = (changed_paths, base_sha = base, head_sha = 'h1') => ({ base_sha, head_sha, changed_paths });
    // The promoted first attempt wins over the later one.
    task('T-1', 'Fix alpha', [cand(['src/alpha.mjs', 'src/gamma.mjs', 'src/new.mjs']), cand(['src/beta.mjs'], base, 'h2')],
      { promotion: { reviewed_head: 'h1' } });
    task('T-2', 'Unmatched words', [cand(['src/gamma.mjs'])]);
    task('T-3', 'Fix alpha', [cand(['src/new.mjs'])]);
    task('T-4', 'Fix alpha', [cand(['src/alpha.mjs'], null)]);
    task('T-5', 'Fix alpha', [cand(['src/alpha.mjs'], '0'.repeat(40))]);
    task('T-6', 'Fix alpha', [cand([])]);
    task('T-7', 'Fix alpha', []);
    task('T-8', 'Fix alpha', [cand(['src/alpha.mjs'])], { kind: 'report' });
    put(`${TASKS}/T-9.json`, '{');

    const result = evaluate(repo);
    assert.deepEqual(result.tasks.map(t => t.id), ['T-1', 'T-2']);
    for (const key of Object.keys(PREDICTORS)) {
      const [first, second] = result.tasks.map(t => t[key]);
      // alpha plus its import beta are selected; alpha and gamma changed at base.
      assert.deepEqual(first, { hits: 1, selected: key === 'focusPlan' ? 2 : 1, targets: 2,
        recall: 0.5, precision: key === 'focusPlan' ? 0.5 : 1 });
      // Nothing selected: recall is measured as 0, precision is unknown.
      assert.deepEqual(second, { hits: 0, selected: 0, targets: 1, recall: 0, precision: null });
      assert.equal(result.overall[key].mean_recall, 0.25);
      assert.equal(result.overall[key].precision_unknown_tasks, 1);
      assert.equal(result.text_names_a_target[key].mean_recall, null);
    }
    assert.equal(result.tasks[0].changed_new, 1);
    assert.equal(result.records_not_completed_code, 1);
    assert.deepEqual(Object.fromEntries(result.skipped.map(s => [s.id, s.reason])), {
      'T-3': 'no-changed-file-existed-at-base', 'T-4': 'no-recorded-base', 'T-5': 'base-unavailable',
      'T-6': 'no-recorded-changed-paths', 'T-7': 'no-candidate', 'T-9': 'unreadable-record' });
    assert.deepEqual(evaluate(repo), result);
    console.log('focus-eval self-test passed');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--self-test') selfTest();
  else console.log(JSON.stringify(evaluate(fileURLToPath(new URL('../../', import.meta.url))), null, 2));
}
