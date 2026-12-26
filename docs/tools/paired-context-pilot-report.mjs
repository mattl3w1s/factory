#!/usr/bin/env node
// Offline, read-only validator and summary for one F-135 paired context pilot report. Prints JSON to stdout.
// Writes nothing in normal use, launches nothing and calls no provider.
//   node docs/tools/paired-context-pilot-report.mjs --manifest F --config F --suite F --report F [--manifest-sha256 HEX]
//   node docs/tools/paired-context-pilot-report.mjs --self-test   (uses temporary files, git and the local CLI)
// Any contract mismatch prints {"ok":false,"error":CODE} and exits 1. Errors never echo input text or paths.
import { readFileSync, statSync, writeFileSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_BYTES = 4 * 1024 * 1024;
const COMPONENTS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const STATUSES = ['verified', 'failed', 'no_change', 'cancelled'];
const CONTROL = 'minimal';
const TREATMENT = 'focused';
const VARIANTS = [CONTROL, TREATMENT];

// The rule F-135 fixed before any trial. A manifest carrying any other rule is rejected.
const RETENTION = {
  control: CONTROL,
  treatment: TREATMENT,
  gate: 'Both variants end verified and report numeric input, output, cacheRead and cacheWrite. Otherwise: no conclusion. Missing values are unknown, never zero.',
  primary: 'input + output + cacheRead + cacheWrite tokens per verified run, with each component reported separately. The treatment is retained for repeated trials only if its total is strictly lower than the control.',
  contextBytes: 'contextMetrics.promptBytes + contextMetrics.resultBytes per verified run. Descriptive only: files read with native client tools are not observed, and the treatment prompt is longer by construction.',
  claims: 'No efficiency claim from a dry run or from this single repeat. Variant order is fixed at one repeat, so order and cache effects are not controlled.'
};

class Invalid extends Error {}
const need = (ok, code) => { if (!ok) throw new Invalid(code); };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const onlyKeys = (value, keys, code) => need(isObject(value) && Object.keys(value).every(key => keys.includes(key)), code);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

// Each file is read once, so the bytes that are hashed are the bytes that are parsed.
function read(path, name) {
  let bytes;
  try {
    const info = statSync(path);
    need(info.isFile() && info.size <= MAX_BYTES, name + '_unreadable');
    bytes = readFileSync(path);
  } catch { throw new Invalid(name + '_unreadable'); }
  let data;
  try { data = JSON.parse(bytes.toString('utf8')); } catch { throw new Invalid(name + '_not_json'); }
  need(isObject(data), name + '_schema');
  return { bytes, data };
}

function checkManifest(manifest) {
  onlyKeys(manifest, ['schema', 'factory', 'targetBase', 'configSha256', 'suiteSha256', 'retention', 'dispatch'], 'manifest_schema');
  need(manifest.schema === 1, 'manifest_schema');
  onlyKeys(manifest.factory, ['commit', 'dirty'], 'manifest_schema');
  need(matches(manifest.factory.commit, COMMIT) && typeof manifest.factory.dirty === 'boolean', 'manifest_schema');
  need(matches(manifest.targetBase, COMMIT), 'manifest_target_base');
  need(matches(manifest.configSha256, HEX64) && matches(manifest.suiteSha256, HEX64), 'manifest_pin');
  need(isDeepStrictEqual(manifest.retention, RETENTION), 'manifest_retention');
}

function checkSuite(suite) {
  onlyKeys(suite, ['tasks', 'variants', 'repeats'], 'suite_schema');
  need(suite.repeats === 1, 'suite_repeats');
  need(Array.isArray(suite.tasks) && suite.tasks.length === 1, 'suite_tasks');
  const [task] = suite.tasks;
  onlyKeys(task, ['id', 'prompt'], 'suite_tasks');
  need(matches(task.id, /^[a-z0-9][a-z0-9-]{0,63}$/) && typeof task.prompt === 'string' && task.prompt.length > 0, 'suite_tasks');
  need(Array.isArray(suite.variants) && suite.variants.length === 2, 'suite_variants');
  const variants = VARIANTS.map(id => {
    const found = suite.variants.filter(v => isObject(v) && v.id === id);
    need(found.length === 1, 'suite_variants');
    const [variant] = found;
    onlyKeys(variant, ['id', 'context', 'focusLimit', 'adapter', 'model', 'timeoutMs'], 'suite_variants');
    need(variant.context === id, 'suite_context');
    const focusLimit = variant.focusLimit ?? 8;
    need(Number.isInteger(focusLimit) && focusLimit >= 1 && focusLimit <= 100, 'suite_variants');
    need(matches(variant.adapter, /^(pi|claude|cursor|mock)$/), 'suite_variants');
    need(matches(variant.model, /^[a-zA-Z0-9][a-zA-Z0-9._:/+@-]{0,150}$/), 'suite_variants');
    return { ...variant, focusLimit };
  });
  const shared = ({ adapter, model, timeoutMs }) => ({ adapter, model, timeoutMs });
  need(isDeepStrictEqual(shared(variants[0]), shared(variants[1])), 'suite_variants_not_paired');
  return { task: task.id, variants };
}

function checkReport(report, manifest, { task, variants }) {
  onlyKeys(report, ['schema', 'base', 'created', 'trials', 'summary'], 'report_schema');
  need(report.schema === 1 && Array.isArray(report.trials) && Array.isArray(report.summary), 'report_schema');
  need(report.base === manifest.targetBase, 'report_base_mismatch');
  const byVariant = new Map();
  const runIds = new Set();
  for (const trial of report.trials) {
    onlyKeys(trial, ['task', 'variant', 'repeat', 'id', 'status', 'usage', 'ms', 'base', 'context', 'focusLimit', 'focus', 'contextMetrics'], 'trial_schema');
    const variant = variants.find(v => v.id === trial.variant);
    need(trial.task === task && variant && trial.repeat === 0, 'trial_unexpected');
    need(!byVariant.has(trial.variant), 'trial_duplicate');
    need(typeof trial.id === 'string' && trial.id.length > 0, 'trial_schema');
    need(!runIds.has(trial.id), 'trial_duplicate');
    need(trial.base === manifest.targetBase, 'trial_base_mismatch');
    need(trial.context === variant.context && trial.focusLimit === variant.focusLimit, 'trial_context_mismatch');
    need(STATUSES.includes(trial.status), 'trial_status');
    runIds.add(trial.id);
    byVariant.set(trial.variant, trial);
  }
  need(byVariant.size === variants.length, 'trial_missing');
  need(report.summary.length === variants.length, 'summary_mismatch');
  for (const { id } of variants) {
    const rows = report.summary.filter(row => isObject(row) && row.variant === id);
    need(rows.length === 1 && rows[0].trials === 1 && rows[0].verified === (byVariant.get(id).status === 'verified' ? 1 : 0), 'summary_mismatch');
  }
  return byVariant;
}

// Returns a nonnegative safe integer, or null with the reason recorded under `name`. Never substitutes zero.
function observe(source, key, name, unknown) {
  const value = isObject(source) ? source[key] : undefined;
  if (Number.isSafeInteger(value) && value >= 0) return value;
  unknown[name] = !isObject(source) ? 'container_missing' : value === undefined ? 'missing' : value === null ? 'null' : 'invalid';
  return null;
}

function total(values, name, unknown) {
  const sum = values.some(v => v === null) ? null : values.reduce((a, b) => a + b, 0);
  if (Number.isSafeInteger(sum)) return sum;
  unknown[name] = sum === null ? 'component_unknown' : 'overflow';
  return null;
}

function summarizeTrial(variant, trial) {
  const unknown = {};
  const usage = Object.fromEntries(COMPONENTS.map(key => [key, observe(trial.usage, key, 'usage.' + key, unknown)]));
  const totalTokens = total(Object.values(usage), 'totalTokens', unknown);
  const promptBytes = observe(trial.contextMetrics, 'promptBytes', 'context.promptBytes', unknown);
  const resultBytes = observe(trial.contextMetrics, 'resultBytes', 'context.resultBytes', unknown);
  const totalBytes = total([promptBytes, resultBytes], 'context.totalBytes', unknown);
  const durationMs = observe(trial, 'ms', 'durationMs', unknown);
  return { variant, status: trial.status, verified: trial.status === 'verified', usage, totalTokens, context: { promptBytes, resultBytes, totalBytes }, durationMs, unknown };
}

function gate(control, treatment) {
  const reasons = [];
  for (const row of [control, treatment]) {
    if (!row.verified) reasons.push(row.variant + '_not_verified');
    if (row.totalTokens === null) reasons.push(row.variant + '_usage_incomplete');
    // A run cannot be verified work by a native solver with no tokens at all: treat as no observed inference.
    else if (row.totalTokens === 0) reasons.push(row.variant + '_no_inference_observed');
  }
  if (reasons.length) return { decision: 'no_conclusion', reasons };
  return treatment.totalTokens < control.totalTokens
    ? { decision: 'repeat_candidate', reasons: ['treatment_total_strictly_lower'] }
    : { decision: 'not_retained', reasons: ['treatment_total_not_lower'] };
}

// Reported retention arithmetic is not independently verified pilot evidence. Even a
// caller-supplied matching manifest digest binds bytes, not the actual execution.
function evidenceEligibility(manifestPinned, factoryDirty) {
  return {
    status: 'diagnostic_only',
    independentlyVerified: false,
    repeatAuthorized: false,
    promotionAuthorized: false,
    manifestPinMatched: manifestPinned ? true : null,
    oracleExecutionObserved: null,
    reasons: [
      ...(!manifestPinned ? ['external_manifest_pin_missing'] : []),
      ...(factoryDirty ? ['factory_declared_dirty'] : []),
      'actual_adapter_unobserved',
      'actual_model_unobserved',
      'actual_route_unobserved',
      'actual_factory_revision_unobserved',
      'oracle_execution_unobserved',
      'report_not_authenticated'
    ]
  };
}

export function summarize(paths) {
  const manifest = read(paths.manifest, 'manifest');
  const manifestSha256 = sha256(manifest.bytes);
  if (paths.manifestSha256 !== undefined) need(paths.manifestSha256 === manifestSha256, 'manifest_pin_mismatch');
  checkManifest(manifest.data);
  const config = read(paths.config, 'config');
  need(sha256(config.bytes) === manifest.data.configSha256, 'config_pin_mismatch');
  need(Array.isArray(config.data.checks) && config.data.checks.length > 0, 'config_schema');
  const suite = read(paths.suite, 'suite');
  need(sha256(suite.bytes) === manifest.data.suiteSha256, 'suite_pin_mismatch');
  const contract = checkSuite(suite.data);
  const report = read(paths.report, 'report');
  const trials = checkReport(report.data, manifest.data, contract);
  const rows = contract.variants.map(v => summarizeTrial(v.id, trials.get(v.id)));
  const { adapter, model } = contract.variants[0];
  return {
    ok: true,
    schema: 1,
    task: contract.task,
    targetBase: manifest.data.targetBase,
    pins: {
      manifestSha256, manifestPinned: paths.manifestSha256 !== undefined,
      configSha256: manifest.data.configSha256, suiteSha256: manifest.data.suiteSha256, reportSha256: sha256(report.bytes)
    },
    provenance: {
      observedInReport: { adapter: null, model: null, route: null, factoryRevision: null },
      reason: 'The benchmark report does not carry adapter, model, route or Factory revision. Matching hashes do not establish them.',
      requestedBySuite: { adapter, model },
      declaredByManifest: { factoryRevision: manifest.data.factory.commit, factoryDirty: manifest.data.factory.dirty }
    },
    evidenceEligibility: evidenceEligibility(paths.manifestSha256 !== undefined, manifest.data.factory.dirty),
    variants: rows,
    retention: { control: CONTROL, treatment: TREATMENT, ...gate(...rows) },
    remainingQuota: null,
    limitations: [
      'One repeat in a fixed order: no savings, efficiency or quota claim. A repeat candidate is diagnostic only and does not authorize more trials.',
      'Context bytes are descriptive: native client file reads are not observed and the treatment prompt is longer by construction.',
      'Verified status is as reported; this tool does not rerun checks or authenticate the report.'
    ]
  };
}

async function selfTest() {
  const assert = (await import('node:assert/strict')).default;
  const { spawnSync } = await import('node:child_process');
  const { generate } = await import('./paired-context-pilot.mjs');
  const self = fileURLToPath(import.meta.url);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'pilot-report-test-')));
  const results = [];
  try {
    const pilot = generate(join(scratch, 'pilot'));
    const paths = { manifest: join(pilot.root, 'manifest.json'), config: join(pilot.root, 'project.json'), suite: join(pilot.root, 'suite.json') };
    const original = Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, readFileSync(path)]));
    const suite = JSON.parse(original.suite);
    const base = pilot.manifest.targetBase;
    const trial = (id, usage, status = 'verified') => ({
      task: suite.tasks[0].id, variant: id, repeat: 0, id: 'secret-run-' + id, status, usage, ms: 1200, base, context: id, focusLimit: 8,
      focus: id === TREATMENT ? { files: [{ path: 'secret/path.mjs' }] } : null,
      contextMetrics: { promptBytes: 900, resultBytes: 0, calls: 0 }
    });
    const reportOf = trials => ({ schema: 1, base, created: '2000-01-01T00:00:00.000Z', trials, summary: trials.map(t => ({ variant: t.variant, trials: 1, verified: t.status === 'verified' ? 1 : 0 })) });
    const tokens = (input, output = 2, cacheRead = 3, cacheWrite = 4) => ({ input, output, cacheRead, cacheWrite, usd: 0.1 });
    let n = 0;
    const file = data => {
      const path = join(scratch, 'f' + ++n + '.json');
      writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data));
      return path;
    };
    const cli = overrides => {
      const args = Object.entries({ ...paths, ...overrides }).flatMap(([key, value]) => ['--' + key, value]);
      const out = spawnSync(process.execPath, [self, ...args], { encoding: 'utf8', env: {}, timeout: 30000 });
      return { status: out.status, stdout: out.stdout, stderr: out.stderr, json: JSON.parse(out.stdout) };
    };

    // Independent evaluator: recomputes aggregates from the raw report without the tool's helpers.
    const expected = report => {
      const rows = VARIANTS.map(id => {
        const t = report.trials.find(x => x.variant === id);
        const parts = ['input', 'output', 'cacheRead', 'cacheWrite'].map(k => {
          const v = t.usage ? t.usage[k] : undefined;
          return typeof v === 'number' && v >= 0 && v % 1 === 0 && v <= 9007199254740991 ? v : null;
        });
        return { ok: t.status === 'verified', parts, sum: parts.includes(null) ? null : parts[0] + parts[1] + parts[2] + parts[3] };
      });
      const decision = rows.every(r => r.ok && r.sum > 0) ? (rows[1].sum < rows[0].sum ? 'repeat_candidate' : 'not_retained') : 'no_conclusion';
      return { rows, decision };
    };
    const evaluate = (name, report, decision) => {
      const out = cli({ report: file(report) });
      assert.equal(out.status, 0, name + ': ' + out.stdout);
      const want = expected(report);
      assert.equal(out.json.retention.decision, want.decision, name);
      assert.equal(out.json.retention.decision, decision, name);
      out.json.variants.forEach((row, i) => {
        assert.deepEqual(Object.values(row.usage), want.rows[i].parts, name);
        assert.equal(row.totalTokens, want.rows[i].sum, name);
      });
      for (const leak of ['secret', scratch, suite.tasks[0].prompt.slice(0, 30)]) assert.equal(out.stdout.includes(leak), false, name + ' leaked');
      results.push(name);
      return out.json;
    };
    const both = (a, b, sa, sb) => reportOf([trial(CONTROL, a, sa), trial(TREATMENT, b, sb)]);

    evaluate('treatment lower', both(tokens(100), tokens(50)), 'repeat_candidate');
    evaluate('treatment equal', both(tokens(100), tokens(100)), 'not_retained');
    evaluate('treatment higher', both(tokens(100), tokens(101)), 'not_retained');
    evaluate('one failed', both(tokens(100), tokens(50), 'verified', 'failed'), 'no_conclusion');
    for (const [name, usage] of [
      ['usage empty', {}], ['usage null', null], ['usage absent', undefined], ['component null', tokens(null)],
      ['component missing', { input: 1, output: 1, cacheRead: 1 }], ['component negative', tokens(-1)],
      ['component fraction', tokens(1.5)], ['component string', tokens('5')], ['component unsafe', tokens(2 ** 60)]
    ]) {
      const out = evaluate(name, both(tokens(100), usage), 'no_conclusion');
      assert.equal(out.variants[1].totalTokens, null);
      assert.ok(Object.keys(out.variants[1].unknown).length > 1);
    }
    const zero = evaluate('single zero component is observed', both(tokens(100), tokens(0)), 'repeat_candidate');
    assert.equal(zero.variants[1].usage.input, 0);
    evaluate('all-zero usage is not inference', both(tokens(100), tokens(0, 0, 0, 0)), 'no_conclusion');

    const unknownContext = both(tokens(100), tokens(50));
    unknownContext.trials[0].contextMetrics.promptBytes = null;
    delete unknownContext.trials[0].ms;
    const partial = evaluate('unknown context bytes and duration stay null', unknownContext, 'repeat_candidate');
    assert.deepEqual(partial.variants[0].context, { promptBytes: null, resultBytes: 0, totalBytes: null });
    assert.equal(partial.variants[0].durationMs, null);
    assert.equal(partial.variants[0].unknown['context.promptBytes'], 'null');
    assert.equal(partial.variants[0].unknown.durationMs, 'missing');
    assert.deepEqual(partial.provenance.observedInReport, { adapter: null, model: null, route: null, factoryRevision: null });
    assert.equal(partial.remainingQuota, null);

    const good = () => both(tokens(100), tokens(50));
    const reject = (name, error, overrides) => {
      const out = cli({ report: file(good()), ...overrides });
      assert.equal(out.status, 1, name);
      assert.deepEqual(out.json, { ok: false, error }, name);
      assert.equal(out.stderr, '', name);
      results.push(name);
    };
    const mutate = change => { const r = good(); change(r); return { report: file(r) }; };
    reject('report schema', 'report_schema', mutate(r => { r.schema = 2; }));
    reject('unknown report field', 'report_schema', mutate(r => { r.extra = 1; }));
    reject('unknown trial field', 'trial_schema', mutate(r => { r.trials[0].extra = 1; }));
    reject('report base', 'report_base_mismatch', mutate(r => { r.base = '0'.repeat(40); }));
    reject('trial base', 'trial_base_mismatch', mutate(r => { r.trials[1].base = '0'.repeat(40); }));
    reject('duplicate trial', 'trial_duplicate', mutate(r => { r.trials.push(structuredClone(r.trials[0])); }));
    reject('duplicate run id', 'trial_duplicate', mutate(r => { r.trials[1].id = r.trials[0].id; }));
    reject('missing trial', 'trial_missing', mutate(r => { r.trials.pop(); }));
    reject('extra variant', 'trial_unexpected', mutate(r => { r.trials.push({ ...r.trials[0], variant: 'graph', id: 'z' }); }));
    reject('second repeat', 'trial_unexpected', mutate(r => { r.trials[1].repeat = 1; }));
    reject('other task', 'trial_unexpected', mutate(r => { r.trials[1].task = 'other'; }));
    reject('invalid context', 'trial_context_mismatch', mutate(r => { r.trials[1].context = 'tools'; }));
    reject('focus limit', 'trial_context_mismatch', mutate(r => { r.trials[1].focusLimit = 9; }));
    reject('status', 'trial_status', mutate(r => { r.trials[1].status = 'running'; }));
    reject('summary disagrees', 'summary_mismatch', mutate(r => { r.summary[0].verified = 0; }));
    reject('report not JSON', 'report_not_json', { report: file('{"prompt": secret') });
    reject('report missing', 'report_unreadable', { report: join(scratch, 'absent.json') });
    reject('report oversized', 'report_unreadable', { report: file(' '.repeat(MAX_BYTES + 1)) });
    reject('report is a directory', 'report_unreadable', { report: scratch });
    reject('config pin', 'config_pin_mismatch', { config: file(original.config.toString() + ' ') });
    reject('suite pin', 'suite_pin_mismatch', { suite: file(original.suite.toString() + ' ') });
    reject('manifest pin', 'manifest_pin_mismatch', { 'manifest-sha256': '0'.repeat(64) });
    const manifestWith = change => { const m = JSON.parse(original.manifest); change(m); return { manifest: file(m) }; };
    reject('manifest schema', 'manifest_schema', manifestWith(m => { m.schema = 2; }));
    reject('manifest pin malformed', 'manifest_pin', manifestWith(m => { m.configSha256 = 'abc'; }));
    reject('manifest base malformed', 'manifest_target_base', manifestWith(m => { m.targetBase = 'main'; }));
    reject('retention rule altered', 'manifest_retention', manifestWith(m => { m.retention.primary = 'lower or equal'; }));
    const resuited = change => {
      const s = JSON.parse(original.suite);
      change(s);
      const text = JSON.stringify(s);
      return { suite: file(text), ...manifestWith(m => { m.suiteSha256 = sha256(text); }) };
    };
    reject('suite repeats', 'suite_repeats', resuited(s => { s.repeats = 2; }));
    reject('suite context', 'suite_context', resuited(s => { s.variants[1].context = 'tools'; }));
    reject('suite unpaired models', 'suite_variants_not_paired', resuited(s => { s.variants[1].model = 'other'; }));
    reject('unknown option', 'usage', { verbose: 'x' });

    const pinned = cli({ report: file(good()), 'manifest-sha256': sha256(original.manifest) });
    assert.equal(pinned.json.pins.manifestPinned, true);
    results.push('manifest pin accepted');

    // Evidence eligibility is separate from arithmetic and fails closed even with matching bytes.
    const assertDiagnostic = (json, pinMatched, dirty) => {
      assert.deepEqual(json.evidenceEligibility, {
        status: 'diagnostic_only',
        independentlyVerified: false,
        repeatAuthorized: false,
        promotionAuthorized: false,
        manifestPinMatched: pinMatched,
        oracleExecutionObserved: null,
        reasons: [
          ...(pinMatched === null ? ['external_manifest_pin_missing'] : []),
          ...(dirty ? ['factory_declared_dirty'] : []),
          'actual_adapter_unobserved', 'actual_model_unobserved', 'actual_route_unobserved',
          'actual_factory_revision_unobserved', 'oracle_execution_unobserved', 'report_not_authenticated'
        ]
      });
      assert.deepEqual(json.provenance.observedInReport, { adapter: null, model: null, route: null, factoryRevision: null });
    };
    const missingPin = cli({ report: file(good()) });
    assert.equal(missingPin.json.retention.decision, 'repeat_candidate');
    assertDiagnostic(missingPin.json, null, JSON.parse(original.manifest).factory.dirty);
    results.push('lower treatment without external pin is diagnostic only');
    const dirtyManifest = manifestWith(m => { m.factory.dirty = true; });
    const dirty = cli({ report: file(good()), ...dirtyManifest, 'manifest-sha256': sha256(readFileSync(dirtyManifest.manifest)) });
    assert.equal(dirty.json.retention.decision, 'repeat_candidate');
    assertDiagnostic(dirty.json, true, true);
    results.push('dirty declaration with matching external pin is diagnostic only');
    const cleanManifest = manifestWith(m => { m.factory.dirty = false; });
    const clean = cli({ report: file(good()), ...cleanManifest, 'manifest-sha256': sha256(readFileSync(cleanManifest.manifest)) });
    assert.equal(clean.json.retention.decision, 'repeat_candidate');
    assertDiagnostic(clean.json, true, false);
    results.push('clean declaration with matching pin still has unobserved execution');
    for (const report of [
      both(tokens(100), tokens(50), 'verified', 'failed'),
      both(tokens(100), { input: 1 }),
      both(tokens(100), tokens(0, 0, 0, 0))
    ]) {
      const result = cli({ report: file(report) });
      assert.equal(result.json.retention.decision, 'no_conclusion');
      assertDiagnostic(result.json, null, JSON.parse(original.manifest).factory.dirty);
    }
    results.push('failed, partial and all-zero trials remain inconclusive and diagnostic');

    // A real report from the existing CLI with native trust off: no inference happens.
    const real = join(scratch, 'real-report.json');
    const marker = join(scratch, 'client-was-launched');
    const sentinel = join(scratch, 'sentinel-client');
    writeFileSync(sentinel, `#!/bin/sh\n: > '${marker.replaceAll("'", "'\\''")}'\nexit 1\n`, { mode: 0o700 });
    const env = { ...process.env, FACTORY_CLAUDE_BIN: sentinel };
    delete env.FACTORY_TRUST_NATIVE;
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../../src/cli.mjs', import.meta.url)), 'benchmark', '--repo', pilot.target,
      '--config', paths.config, '--suite', paths.suite, '--data', join(scratch, 'data'), '--out', real], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(run.status, 0, run.stderr);
    const bytes = readFileSync(real);
    const none = evaluate('real no-inference report', JSON.parse(bytes), 'no_conclusion');
    assert.equal(none.variants[0].unknown['usage.input'], 'missing');
    assert.throws(() => statSync(marker));
    cli({ report: real });
    assert.deepEqual(readFileSync(real), bytes);
    for (const [key, path] of Object.entries(paths)) assert.deepEqual(readFileSync(path), original[key]);
    results.push('input bytes unchanged');

    console.log(JSON.stringify({ passed: results.length, checks: results }, null, 2));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ allowPositionals: false, options: {
      manifest: { type: 'string' }, config: { type: 'string' }, suite: { type: 'string' }, report: { type: 'string' },
      'manifest-sha256': { type: 'string' }, 'self-test': { type: 'boolean' }
    } }));
  } catch { throw new Invalid('usage'); }
  if (values['self-test']) return selfTest();
  need(values.manifest && values.config && values.suite && values.report, 'usage');
  console.log(JSON.stringify(summarize({ ...values, manifestSha256: values['manifest-sha256'] }), null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    if (error instanceof Invalid) console.log(JSON.stringify({ ok: false, error: error.message }));
    // Only the self-test reaches here with another error; the normal path stays silent about its cause.
    else if (process.argv.includes('--self-test')) console.error(error.message);
    else console.log(JSON.stringify({ ok: false, error: 'internal' }));
    process.exitCode = 1;
  });
}
