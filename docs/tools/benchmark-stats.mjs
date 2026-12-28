#!/usr/bin/env node
// Offline, read-only paired statistics over benchmark() report files. Prints JSON to stdout.
// Launches no solver and calls no provider.
//   node docs/tools/benchmark-stats.mjs --control ID --treatment ID [--min-pairs N] [--seed N] REPORT.json [REPORT.json ...]
//   node docs/tools/benchmark-stats.mjs --self-test   (uses temporary files)
// A failed or cancelled trial counts as missing usage even if it carries counts: a report does not
// name the adapter or say why a trial failed, and an interrupted Pi trial can hold partial counts.
// This also excludes trials that only failed verification.
// Invalid input prints {"ok":false,"error":CODE} and exits 1. Errors never echo input text or paths.
import { readFileSync, realpathSync, statSync, symlinkSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_BYTES = 16 * 1024 * 1024;
const COMPONENTS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const MIN_PAIRS = 5;
const MAX_PAIRS = 2000;
const RESAMPLES = 10000;
const INTERRUPTIBLE = ['failed', 'cancelled'];
const CONFIDENCE = 0.95;

class Invalid extends Error {}
const need = (ok, code) => { if (!ok) throw new Invalid(code); };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isName = value => typeof value === 'string' && /^[^\p{C}]{1,128}$/u.test(value);
const isCommit = value => typeof value === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value);
const mean = values => values.reduce((s, v) => s + v, 0) / values.length;

// Token counts for one trial. A missing or invalid component stays null. An all-zero
// observation is a placeholder, not measured zero inference, so it has no total.
function tokens(usage) {
  const counts = Object.fromEntries(COMPONENTS.map(key => {
    const value = isObject(usage) ? usage[key] : undefined;
    return [key, Number.isSafeInteger(value) && value >= 0 ? value : null];
  }));
  const values = Object.values(counts);
  const sum = values.includes(null) ? null : values.reduce((s, v) => s + v, 0);
  return { ...counts, total: sum !== null && sum > 0 && Number.isSafeInteger(sum) ? sum : null };
}

// Counts from a trial that may have been interrupted are not known to cover the whole trial.
const trialTokens = trial => tokens(INTERRUPTIBLE.includes(trial.status) ? undefined : trial.usage);

// Small seeded generator (mulberry32), so the same input and seed give the same interval.
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Percentile bootstrap of the mean, resampling whole pairs.
function bootstrap(differences, seed) {
  const next = random(seed), n = differences.length, means = new Float64Array(RESAMPLES);
  for (let i = 0; i < RESAMPLES; i++) {
    let sum = 0;
    for (let j = 0; j < n; j++) sum += differences[Math.floor(next() * n)];
    means[i] = sum / n;
  }
  means.sort();
  const tail = (1 - CONFIDENCE) / 2;
  return { lower: means[Math.floor(tail * (RESAMPLES - 1))], upper: means[Math.ceil((1 - tail) * (RESAMPLES - 1))] };
}

export function analyze(reports, { control, treatment, minPairs = MIN_PAIRS, seed = 1 }) {
  need(isName(control) && isName(treatment) && control !== treatment, 'variant_arguments');
  need(Number.isSafeInteger(minPairs) && minPairs >= MIN_PAIRS, 'min_pairs');
  need(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'seed');
  need(Array.isArray(reports) && reports.length > 0, 'no_reports');

  let base = null;
  const ids = new Set(), pairs = new Map(), definitions = new Map();
  const groups = new Map([[control, []], [treatment, []]]);
  reports.forEach((report, index) => {
    need(isObject(report) && report.schema === 1 && Array.isArray(report.trials) && report.trials.length > 0, 'report_schema');
    need(isCommit(report.base), 'report_base');
    base ??= report.base;
    need(report.base === base, 'base_mismatch');
    for (const trial of report.trials) {
      need(isObject(trial) && isName(trial.task) && isName(trial.variant) && isName(trial.status) && isName(trial.id)
        && Number.isSafeInteger(trial.repeat) && trial.repeat >= 0, 'trial_schema');
      need(trial.base === base, 'base_mismatch');
      // A run id seen twice means the same evidence was supplied twice.
      need(!ids.has(trial.id), 'duplicate_trial');
      ids.add(trial.id);
      if (!groups.has(trial.variant)) continue;
      const definition = JSON.stringify([trial.context ?? null, trial.focusLimit ?? null]);
      need((definitions.get(trial.variant) ?? definition) === definition, 'variant_mismatch');
      definitions.set(trial.variant, definition);
      groups.get(trial.variant).push(trial);
      const key = JSON.stringify([trial.task, trial.repeat, index]);
      const pair = pairs.get(key) ?? { task: trial.task, repeat: trial.repeat, report: index, trials: {} };
      need(!Object.hasOwn(pair.trials, trial.variant === control ? 'control' : 'treatment'), 'duplicate_pairing');
      pair.trials[trial.variant === control ? 'control' : 'treatment'] = trial;
      pairs.set(key, pair);
    }
  });
  need(groups.get(control).length > 0, 'control_absent');
  need(groups.get(treatment).length > 0, 'treatment_absent');

  const rate = variant => {
    const group = groups.get(variant), verified = group.filter(t => t.status === 'verified').length;
    return { variant, trials: group.length, verified, verifiedRate: verified / group.length, usageMissing: group.filter(t => trialTokens(t).total === null).length };
  };
  const variants = { control: rate(control), treatment: rate(treatment) };

  // Order by trial identity, not by file order, so the seeded result does not depend on argument order.
  const order = pair => JSON.stringify([pair.task, pair.repeat, pair.trials.control?.id ?? pair.trials.treatment.id]);
  const sorted = [...pairs.values()].map(pair => [order(pair), pair]).sort((a, b) => a[0] < b[0] ? -1 : 1).map(entry => entry[1]);
  const rows = [];
  let unpairedTrials = 0;
  for (const { task, repeat, report, trials } of sorted) {
    if (!trials.control || !trials.treatment) { unpairedTrials++; continue; }
    const a = trialTokens(trials.control), b = trialTokens(trials.treatment);
    rows.push({
      task, repeat, report,
      controlStatus: trials.control.status,
      treatmentStatus: trials.treatment.status,
      // Treatment minus control. Negative means the treatment used fewer tokens.
      tokenDifference: Object.fromEntries([...COMPONENTS, 'total'].map(key => [key, a[key] === null || b[key] === null ? null : b[key] - a[key]])),
      complete: a.total !== null && b.total !== null
    });
  }
  need(rows.length <= MAX_PAIRS, 'too_many_pairs');
  const completePairs = rows.filter(row => row.complete).length;
  const usageMissing = variants.control.usageMissing + variants.treatment.usageMissing;

  const reasons = [];
  if (usageMissing) reasons.push('usage_missing');
  if (unpairedTrials) reasons.push('unpaired_trials');
  if (completePairs < minPairs) reasons.push('too_few_complete_pairs');

  // Means over only the pairs that reported usage would be biased, so any gap makes them null.
  const whole = !usageMissing && !unpairedTrials && rows.length > 0;
  const meanTokenDifference = Object.fromEntries([...COMPONENTS, 'total'].map(key => [key, whole ? mean(rows.map(row => row.tokenDifference[key])) : null]));
  const interval = reasons.length ? null : { metric: 'mean total token difference per pair', method: 'percentile bootstrap over pairs', confidence: CONFIDENCE, resamples: RESAMPLES, seed, ...bootstrap(rows.map(row => row.tokenDifference.total), seed) };
  const conclusion = !interval ? 'no conclusion'
    : interval.upper < 0 ? 'treatment used fewer tokens'
      : interval.lower > 0 ? 'treatment used more tokens'
        : 'no clear token difference';
  const caveats = variants.treatment.verifiedRate < variants.control.verifiedRate ? ['treatment_verified_rate_lower'] : [];

  return { ok: true, base, reports: reports.length, minPairs, completePairs, pairedTrials: rows.length, unpairedTrials, variants, conclusion, reasons, caveats, meanTokenDifference, interval, pairs: rows };
}

function read(path) {
  let text;
  try {
    const info = statSync(path);
    need(info.isFile() && info.size <= MAX_BYTES, 'report_unreadable');
    text = readFileSync(path, 'utf8');
  } catch { throw new Invalid('report_unreadable'); }
  try { return JSON.parse(text); } catch { throw new Invalid('report_not_json'); }
}

function run(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { control: { type: 'string' }, treatment: { type: 'string' }, 'min-pairs': { type: 'string' }, seed: { type: 'string' } } });
  } catch { throw new Invalid('arguments'); }
  const { values, positionals } = parsed;
  const integer = text => text === undefined ? undefined : /^\d{1,10}$/.test(text) ? Number(text) : NaN;
  return analyze(positionals.map(read), { control: values.control, treatment: values.treatment, minPairs: integer(values['min-pairs']), seed: integer(values.seed) });
}

async function selfTest() {
  const { default: assert } = await import('node:assert/strict');
  const BASE = 'a'.repeat(40);
  const usage = total => ({ input: total - 30, output: 10, cacheRead: 20, cacheWrite: 0 });
  // Treatment uses `saving` fewer input tokens than control in every pair.
  const report = (prefix, pairs, saving = 100) => ({
    schema: 1, base: BASE,
    trials: Array.from({ length: pairs }, (_, repeat) => ['plain', 'graph'].map(variant => ({
      task: 'fix-1', variant, repeat, id: `${prefix}-${variant}-${repeat}`, status: 'verified', base: BASE,
      context: variant, usage: usage(1000 + repeat * 7 - (variant === 'graph' ? saving + repeat : 0))
    }))).flat()
  });
  const options = { control: 'plain', treatment: 'graph' };
  const rejects = (reports, code, extra = {}) => assert.throws(() => analyze(reports, { ...options, ...extra }), error => error instanceof Invalid && error.message === code);
  const edit = (change, pairs = 6) => { const value = report('r', pairs); change(value.trials, value); return value; };

  const good = analyze([report('r', 6)], options);
  assert.equal(good.conclusion, 'treatment used fewer tokens');
  assert.equal(good.completePairs, 6);
  assert.deepEqual(good.reasons, []);
  assert.deepEqual(good.caveats, []);
  assert.deepEqual(good.pairs.map(p => p.tokenDifference.total), [-100, -101, -102, -103, -104, -105]);
  assert.equal(good.meanTokenDifference.total, -102.5);
  assert.equal(good.meanTokenDifference.output, 0);
  assert.ok(good.interval.lower >= -105 && good.interval.upper <= -100 && good.interval.lower < good.interval.upper);
  assert.deepEqual(analyze([report('r', 6)], options), good);
  assert.equal(analyze([report('r', 6, -100)], options).conclusion, 'treatment used more tokens');
  assert.equal(analyze([edit(t => t.forEach(x => { x.usage = usage(x.variant === 'graph' && x.repeat % 2 ? 900 : x.variant === 'graph' ? 1100 : 1000); }))], options).conclusion, 'no clear token difference');

  // Two reports repeat the same task and repeat numbers; argument order does not change the statistics.
  const two = [report('x', 3), report('y', 3, 40)];
  const forward = analyze(two, options), backward = analyze([...two].reverse(), options);
  assert.equal(forward.completePairs, 6);
  assert.deepEqual(forward.interval, backward.interval);

  const failed = analyze([edit(t => { t[1].status = 'failed'; })], options);
  assert.equal(failed.variants.control.verifiedRate, 1);
  assert.equal(failed.variants.treatment.verifiedRate, 5 / 6);
  assert.equal(failed.completePairs, 5);
  assert.equal(failed.pairs[0].treatmentStatus, 'failed');
  assert.deepEqual(failed.caveats, ['treatment_verified_rate_lower']);
  for (const status of ['failed', 'cancelled']) for (const index of [0, 1]) {
    const cut = analyze([edit(t => { t[index].status = status; })], options);
    assert.equal(cut.conclusion, 'no conclusion');
    assert.deepEqual(cut.reasons, ['usage_missing']);
    assert.equal(cut.pairs[0].complete, false);
    assert.equal(cut.pairs[0].tokenDifference.total, null);
    assert.equal(cut.pairs[0].tokenDifference.output, null);
    assert.equal(cut.meanTokenDifference.total, null);
    assert.equal(cut.interval, null);
  }
  // A solver that finished without a patch or without checks still has whole counts.
  for (const status of ['no_change', 'unverified']) assert.equal(analyze([edit(t => { t[1].status = status; })], options).completePairs, 6);

  for (const broken of [{}, { ...usage(900), cacheRead: undefined }, { ...usage(900), output: null }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { ...usage(900), input: -1 }]) {
    const missing = analyze([edit(t => { t[1].usage = broken; })], options);
    assert.equal(missing.conclusion, 'no conclusion');
    assert.ok(missing.reasons.includes('usage_missing'));
    assert.equal(missing.interval, null);
    assert.equal(missing.meanTokenDifference.total, null);
    assert.equal(missing.pairs[0].tokenDifference.total, null);
  }
  const absent = analyze([edit(t => { delete t[1].usage.cacheWrite; })], options);
  assert.equal(absent.pairs[0].tokenDifference.cacheWrite, null);
  assert.equal(absent.pairs[0].tokenDifference.output, 0);

  const few = analyze([report('r', 4)], options);
  assert.equal(few.conclusion, 'no conclusion');
  assert.deepEqual(few.reasons, ['too_few_complete_pairs']);
  assert.equal(few.interval, null);
  assert.equal(analyze([report('r', 6)], { ...options, minPairs: 7 }).conclusion, 'no conclusion');

  const unpaired = analyze([edit(t => t.pop())], options);
  assert.equal(unpaired.unpairedTrials, 1);
  assert.equal(unpaired.conclusion, 'no conclusion');
  assert.equal(unpaired.variants.control.trials, 6);

  // Other variants in the suite are ignored.
  assert.equal(analyze([edit(t => t.push({ ...t[0], variant: 'tools', id: 'extra' }))], options).completePairs, 6);

  const other = report('y', 6);
  other.base = 'b'.repeat(40);
  other.trials.forEach(t => { t.base = other.base; });
  rejects([report('x', 6), other], 'base_mismatch');
  rejects([edit(t => { t[3].base = 'b'.repeat(40); })], 'base_mismatch');
  rejects([edit((t, r) => { delete r.base; })], 'report_base');
  rejects([report('r', 6), report('r', 6)], 'duplicate_trial');
  rejects([edit(t => t.push({ ...t[0], id: 'again' }))], 'duplicate_pairing');
  rejects([edit(t => { t[2].context = 'tools'; })], 'variant_mismatch');
  rejects([edit(t => { t[0].repeat = '0'; })], 'trial_schema');
  rejects([{}], 'report_schema');
  rejects([], 'no_reports');
  rejects([report('r', 6)], 'control_absent', { control: 'nope' });
  rejects([report('r', 6)], 'treatment_absent', { treatment: 'nope' });
  rejects([report('r', 6)], 'variant_arguments', { treatment: 'plain' });
  rejects([report('r', 6)], 'min_pairs', { minPairs: 2 });
  rejects([report('r', 6)], 'seed', { seed: NaN });

  const dir = mkdtempSync(join(tmpdir(), 'benchmark-stats-'));
  try {
    const good1 = join(dir, 'good.json'), bad = join(dir, 'bad.json');
    writeFileSync(good1, JSON.stringify(report('r', 6)));
    writeFileSync(bad, 'CANARY not json');
    const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--control', 'plain', '--treatment', 'graph', ...args], { encoding: 'utf8' });
    const ok = cli('--seed', '1', good1);
    assert.equal(ok.status, 0);
    assert.deepEqual(JSON.parse(ok.stdout), good);
    const link = join(dir, 'linked-stats.mjs');
    symlinkSync(fileURLToPath(import.meta.url), link);
    const linked = spawnSync(process.execPath, [link, '--control', 'plain', '--treatment', 'graph', good1], { encoding: 'utf8' });
    assert.equal(linked.status, 0);
    assert.deepEqual(JSON.parse(linked.stdout), good);
    for (const [args, code] of [[[bad], 'report_not_json'], [[join(dir, 'none.json')], 'report_unreadable'], [['--min-pairs', 'x', good1], 'min_pairs'], [['--unknown', good1], 'arguments']]) {
      const out = cli(...args);
      assert.equal(out.status, 1);
      assert.deepEqual(JSON.parse(out.stdout), { ok: false, error: code });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log('self-test passed');
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv[2] === '--self-test') await selfTest();
  else {
    try { console.log(JSON.stringify(run(process.argv.slice(2)), null, 2)); }
    catch (error) {
      if (!(error instanceof Invalid)) throw error;
      console.log(JSON.stringify({ ok: false, error: error.message }));
      process.exitCode = 1;
    }
  }
}
