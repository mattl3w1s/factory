#!/usr/bin/env node
// Offline orchestration exercise only. There is no provider, launcher, or trust wiring.
// The caller supplies synthetic fixtures, not the actual F-146 preflight receipt.
// No receipt from this helper is an authorization or evidence of a real pilot.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const VARIANTS = ['minimal', 'focused'];
const COMPONENTS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const DIGESTS = ['manifestSha256', 'configSha256', 'suiteSha256'];
const MAX_TRIAL_BYTES = 64 * 1024;
const TRIAL_KEYS = ['task', 'variant', 'repeat', 'id', 'status', 'usage', 'ms', 'base', 'context', 'focusLimit', 'focus', 'contextMetrics'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hex = (value, length) => typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);

// Explicit, synthetic-only receipt: asserted pins are not verified artifact hashes.
// Only these fields are carried forward; unrelated receipt fields are not copied.
function contractFrom(receipt) {
  if (!isObject(receipt) || receipt.mode !== 'synthetic' || receipt.ready !== true ||
      receipt.dispatchAuthorized !== false || receipt.task !== 'invoice-rounding' ||
      !hex(receipt.factoryCommit, 40) || !hex(receipt.targetBase, 40) ||
      !isObject(receipt.pins) || !DIGESTS.every(key => hex(receipt.pins[key], 64))) return null;
  return {
    task: receipt.task,
    factoryCommit: receipt.factoryCommit,
    targetBase: receipt.targetBase,
    pins: Object.fromEntries(DIGESTS.map(key => [key, receipt.pins[key]]))
  };
}

function copyTrial(trial, variant, contract, previous) {
  if (!isObject(trial) || !Object.keys(trial).every(key => TRIAL_KEYS.includes(key)) || trial.task !== contract.task || trial.variant !== variant ||
      trial.repeat !== 0 || trial.context !== variant || trial.focusLimit !== 8 ||
      trial.base !== contract.targetBase || typeof trial.id !== 'string' ||
      trial.id.length === 0 || trial.id.length > 128 || previous.some(t => t.id === trial.id) ||
      !['verified', 'failed', 'no_change', 'cancelled'].includes(trial.status)) return null;
  // Keep the original benchmark-shaped trial, including its usage/context metrics,
  // without recalculating them. Detach it from mutable driver/sink objects.
  try {
    const copy = structuredClone(trial);
    // The eventual report is JSON. Reject exotic containers that could hide
    // unbounded data from JSON's byte measurement; nonfinite token numbers
    // are retained as invalid observations and never count toward readiness.
    const bytes = JSON.stringify(copy, function (key, value) {
      const raw = this[key];
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) &&
          Object.getPrototypeOf(raw) !== Object.prototype &&
          Object.getPrototypeOf(raw) !== null) throw Error('non-JSON trial');
      return value;
    });
    if (Buffer.byteLength(bytes) <= MAX_TRIAL_BYTES) return copy;
  } catch {}
  return null;
}

function stopReason(trial) {
  if (trial.status !== 'verified') return 'not_verified';
  const usage = trial.usage;
  if (!isObject(usage) || !COMPONENTS.every(key =>
    Object.hasOwn(usage, key) && Number.isSafeInteger(usage[key]) && usage[key] >= 0
  )) return 'usage_incomplete';
  const total = COMPONENTS.reduce((sum, key) => sum + usage[key], 0);
  if (!Number.isSafeInteger(total)) return 'usage_incomplete';
  if (total === 0) return 'no_inference_observed';
  return null;
}

/**
 * Run at most one minimal then one focused synthetic trial. The driver receives
 * {task, variant, repeat, base, context, focusLimit}. The sink receives an isolated
 * receipt snapshot; a thrown/rejected or explicitly false sink result stops work.
 * A normal sink return acknowledges only the synthetic receipt, not durable storage.
 * Both callbacks are supplied by the fixture; this function imports no live driver.
 */
export async function sequenceSyntheticPilot({ prerequisite, driver, sink } = {}) {
  let contract = null;
  try { contract = contractFrom(prerequisite); } catch {}
  const trials = [];
  const receipt = (status, reason) => ({
    schema: 1, mode: 'synthetic', status, reason, dispatchAuthorized: false,
    provenance: {
      source: 'injected_synthetic_driver', actualAdapter: null, actualModel: null,
      actualRoute: null, actualFactoryRevision: null, oracleExecutionObserved: null
    },
    contract: contract && structuredClone(contract),
    trials: structuredClone(trials)
  });
  async function persist(status, reason) {
    const result = receipt(status, reason);
    try {
      if (typeof sink !== 'function' || await sink(structuredClone(result)) === false) {
        throw new Error('receipt not accepted');
      }
      return result;
    } catch {
      // Do not retry an ambiguous write. The caller still receives the partial
      // receipt in memory and must not treat it as persisted or run the next trial.
      return { ...result, status: 'stopped', reason: 'receipt_sink_failed', priorReason: reason };
    }
  }

  if (!contract) return persist('stopped', 'prerequisite_missing_or_invalid');
  if (typeof driver !== 'function' || typeof sink !== 'function') {
    return receipt('stopped', 'synthetic_callbacks_required');
  }

  for (const variant of VARIANTS) {
    let trial;
    try {
      const result = await driver(Object.freeze({
        task: contract.task, variant, repeat: 0, base: contract.targetBase,
        context: variant, focusLimit: 8
      }));
      trial = copyTrial(result, variant, contract, trials);
    } catch { return persist('stopped', variant + '_driver_failed'); }
    if (!trial) return persist('stopped', variant + '_trial_invalid');
    trials.push(trial);
    const reason = stopReason(trial);
    if (reason) return persist('stopped', variant + '_' + reason);
    // Focused is not started until minimal has verified status, complete positive
    // usage, and its partial receipt has been successfully handed to the sink.
    const result = await persist(variant === 'minimal' ? 'partial' : 'complete', null);
    if (result.status !== 'partial') return result;
  }
}

async function selfTest() {
  const pin = {
    mode: 'synthetic', ready: true, dispatchAuthorized: false, task: 'invoice-rounding',
    factoryCommit: 'a'.repeat(40), targetBase: 'b'.repeat(40),
    pins: { manifestSha256: 'c'.repeat(64), configSha256: 'd'.repeat(64), suiteSha256: 'e'.repeat(64) }
  };
  const usage = { input: 11, output: 3, cacheRead: 0, cacheWrite: 0 };
  const trial = spec => ({
    ...spec, id: spec.variant + '-1', status: 'verified', usage, ms: 1,
    focus: null, contextMetrics: { promptBytes: 1, resultBytes: 2 }
  });
  const checks = [];
  async function check(name, fn) { await fn(); checks.push(name); }
  async function simulate({ pre = pin, generate = trial, write = () => {} } = {}) {
    const events = [], receipts = [], returned = [];
    const result = await sequenceSyntheticPilot({
      prerequisite: pre,
      driver: async spec => {
        events.push(spec.variant);
        const value = await generate(spec);
        returned.push(value);
        return value;
      },
      sink: async receipt => {
        events.push('sink:' + receipt.status);
        receipts.push(structuredClone(receipt));
        return write(receipt);
      }
    });
    return { result, events, receipts, returned };
  }
  await check('fixed order, partial before focused, exactly two trials, no real provenance', async () => {
    const { result, events, receipts, returned } = await simulate();
    assert.deepEqual(events, ['minimal', 'sink:partial', 'focused', 'sink:complete']);
    assert.equal(receipts[0].trials.length, 1);
    assert.equal(result.status, 'complete');
    assert.deepEqual(result.trials, returned);
    assert.equal(result.mode, 'synthetic');
    assert.equal(result.dispatchAuthorized, false);
    assert.equal(result.provenance.oracleExecutionObserved, null);
    assert.equal(result.provenance.actualAdapter, null);
  });
  for (const status of ['failed', 'no_change', 'cancelled']) {
    await check('minimal ' + status + ' stops and preserves result', async () => {
      const run = await simulate({ generate: spec => ({ ...trial(spec), status }) });
      assert.deepEqual(run.events, ['minimal', 'sink:stopped']);
      assert.equal(run.result.reason, 'minimal_not_verified');
      assert.deepEqual(run.result.trials, run.returned);
    });
  }
  for (const [name, value] of [
    ['missing', { input: 1, output: 2, cacheWrite: 0 }],
    ['null', null], ['nan', { ...usage, output: NaN }],
    ['infinite', { ...usage, output: Infinity }], ['negative', { ...usage, output: -1 }],
    ['overflow', { ...usage, input: Number.MAX_SAFE_INTEGER }],
    ['all-zero', { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }]
  ]) {
    await check('minimal usage ' + name + ' stops', async () => {
      const run = await simulate({ generate: spec => ({ ...trial(spec), usage: value }) });
      assert.equal(run.result.status, 'stopped');
      assert.equal(run.result.reason, name === 'all-zero' ? 'minimal_no_inference_observed' : 'minimal_usage_incomplete');
      assert.deepEqual(run.events, ['minimal', 'sink:stopped']);
      assert.equal(run.result.trials.length, 1);
    });
  }
  for (const key of ['factoryCommit', 'targetBase', ...DIGESTS]) {
    await check('missing pin ' + key + ' never invokes driver', async () => {
      const pre = structuredClone(pin);
      if (DIGESTS.includes(key)) delete pre.pins[key]; else delete pre[key];
      const run = await simulate({ pre });
      assert.equal(run.result.reason, 'prerequisite_missing_or_invalid');
      assert.deepEqual(run.events, ['sink:stopped']);
    });
  }
  await check('real/dry-run and authorized receipts refused', async () => {
    for (const pre of [{ ...pin, mode: 'dry-run' }, { ...pin, ready: false }, { ...pin, dispatchAuthorized: true }]) {
      const run = await simulate({ pre });
      assert.deepEqual(run.events, ['sink:stopped']);
    }
  });
  await check('minimal driver exception is sanitized and does not retry', async () => {
    const run = await simulate({ generate: () => { throw new Error('private-text'); } });
    assert.deepEqual(run.events, ['minimal', 'sink:stopped']);
    assert.equal(run.result.reason, 'minimal_driver_failed');
    assert.equal(run.result.trials.length, 0);
    assert.equal(JSON.stringify(run.result).includes('private-text'), false);
  });
  await check('driver rejection during focused preserves minimal', async () => {
    const run = await simulate({ generate: async spec => {
      if (spec.variant === 'focused') throw Error('private-text');
      return trial(spec);
    } });
    assert.deepEqual(run.events, ['minimal', 'sink:partial', 'focused', 'sink:stopped']);
    assert.equal(run.result.reason, 'focused_driver_failed');
    assert.equal(run.result.trials.length, 1);
  });
  await check('sink failure after minimal stops and returns partial in memory', async () => {
    const run = await simulate({ write: () => { throw new Error('private-text'); } });
    assert.deepEqual(run.events, ['minimal', 'sink:partial']);
    assert.equal(run.result.status, 'stopped');
    assert.equal(run.result.reason, 'receipt_sink_failed');
    assert.equal(run.result.trials.length, 1);
    assert.equal(JSON.stringify(run.result).includes('private-text'), false);
  });
  await check('sink refusal after both trials is not reported complete', async () => {
    const run = await simulate({ write: receipt => receipt.status !== 'complete' });
    assert.deepEqual(run.events, ['minimal', 'sink:partial', 'focused', 'sink:complete']);
    assert.equal(run.result.status, 'stopped');
    assert.equal(run.result.reason, 'receipt_sink_failed');
    assert.equal(run.result.trials.length, 2);
  });
  await check('focused not verified or unknown usage is stopped, not complete', async () => {
    for (const change of [{ status: 'failed' }, { usage: {} }]) {
      const run = await simulate({ generate: spec => ({
        ...trial(spec), ...(spec.variant === 'focused' ? change : {})
      }) });
      assert.deepEqual(run.events, ['minimal', 'sink:partial', 'focused', 'sink:stopped']);
      assert.equal(run.result.status, 'stopped');
      assert.deepEqual(run.result.trials, run.returned);
    }
  });
  await check('wrong/duplicate/oversized/non-JSON trial rejected', async () => {
    for (const change of [{ base: 'x' }, { variant: 'focused' }, { focus: 'x'.repeat(MAX_TRIAL_BYTES) }, { focus: new Map([['x', 'y']]) }, { extra: 1 }]) {
      const run = await simulate({ generate: spec => ({ ...trial(spec), ...change }) });
      assert.equal(run.result.reason, 'minimal_trial_invalid');
      assert.deepEqual(run.events, ['minimal', 'sink:stopped']);
    }
    const run = await simulate({ generate: spec => ({ ...trial(spec), id: 'same' }) });
    assert.equal(run.result.reason, 'focused_trial_invalid');
    assert.equal(run.result.trials.length, 1);
  });
  await check('missing callback cannot invoke driver', async () => {
    const result = await sequenceSyntheticPilot({ prerequisite: pin, driver: () => { throw new Error('must not run'); } });
    assert.equal(result.reason, 'synthetic_callbacks_required');
    assert.equal(result.trials.length, 0);
  });
  await check('sink cannot mutate retained trial or receipt', async () => {
    const run = await simulate({ write: receipt => {
      receipt.trials[0].usage.input = -1;
      receipt.status = 'stopped';
    } });
    assert.equal(run.result.status, 'complete');
    assert.equal(run.result.trials[0].usage.input, usage.input);
  });
  console.log(JSON.stringify({ passed: checks.length, checks }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length === 3 && process.argv[2] === '--self-test') await selfTest();
  else { console.error('Offline synthetic helper: only --self-test is supported'); process.exitCode = 2; }
}
