#!/usr/bin/env node
// Map a bounded local Factory cli-result.json to a queue attempt usage object.
// node docs/tools/runtime-usage-queue.mjs PATH
// node docs/tools/runtime-usage-queue.mjs --self-test
import assert from 'node:assert/strict';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { classifyUsage } from './queue-summary.mjs';

const MAX_BYTES = 65536;
const TOKEN_FIELDS = [
  ['input', 'input_tokens'],
  ['output', 'output_tokens'],
  ['cacheRead', 'cache_read_tokens'],
  ['cacheWrite', 'cache_write_tokens']
];

function fail(category) {
  const err = new Error(category);
  err.category = category;
  throw err;
}

function readBounded(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) fail('input_too_large');
    const buf = Buffer.alloc(MAX_BYTES + 1);
    let n = 0;
    while (n < buf.length) {
      const chunk = readSync(fd, buf, n, buf.length - n, null);
      if (!chunk) break;
      n += chunk;
    }
    if (n > MAX_BYTES) fail('input_too_large');
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

const intToken = value => Number.isInteger(value) && value >= 0 ? value : null;
const cost = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export function cliResultToQueueUsage(cli) {
  if (cli == null || typeof cli !== 'object' || Array.isArray(cli)) fail('invalid_shape');
  const raw = cli.usage;
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) fail('missing_usage');
  const usage = {
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    reported_cost: null,
    subscription_coverage: null,
    actual_charges: null
  };
  for (const [src, dst] of TOKEN_FIELDS) {
    if (!(src in raw)) continue;
    const v = raw[src];
    const n = intToken(v);
    if (n == null && v != null) fail('invalid_token_field');
    usage[dst] = n;
  }
  if ('usd' in raw && raw.usd != null) {
    const c = cost(raw.usd);
    if (c == null) fail('invalid_reported_cost');
    usage.reported_cost = c;
  }
  if (raw.subscription_coverage != null) {
    if (!isValidCoverage(raw.subscription_coverage)) fail('invalid_subscription_coverage');
    usage.subscription_coverage = raw.subscription_coverage;
  }
  if (raw.actual_charges != null) {
    const c = cost(raw.actual_charges);
    if (c == null) fail('invalid_actual_charges');
    usage.actual_charges = c;
  }
  const { label, flags } = classifyUsage(usage);
  const explanation = label === 'complete'
    ? 'All six F-029 usage fields are present numeric values mapped from Factory cli-result.'
    : label === 'partial'
      ? 'Some canonical usage fields mapped from Factory cli-result; missing billing fields remain null/unknown.'
      : 'Usage could not be classified complete or partial from cli-result.';
  return { usage, completeness: label, flags, explanation };
}

function isValidCoverage(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function selfTest() {
  const trial03 = {
    id: 'a70fcb33-335b-4ef4-8d98-2e72c37253a5',
    usage: { input: 14, output: 3707, cacheRead: 300823, cacheWrite: 50467, usd: 0.2690483 }
  };
  const out = cliResultToQueueUsage(trial03);
  assert.equal(out.completeness, 'partial');
  assert.equal(out.usage.input_tokens, 14);
  assert.equal(out.usage.output_tokens, 3707);
  assert.equal(out.usage.cache_read_tokens, 300823);
  assert.equal(out.usage.cache_write_tokens, 50467);
  assert.equal(out.usage.reported_cost, 0.2690483);
  assert.equal(out.usage.subscription_coverage, null);
  assert.equal(out.usage.actual_charges, null);
  assert.equal(out.flags.length, 0);

  assert.throws(() => cliResultToQueueUsage({ usage: { input: -1 } }), /invalid_token_field/);
  assert.throws(() => cliResultToQueueUsage({ usage: { input: 1.5 } }), /invalid_token_field/);
  assert.throws(() => cliResultToQueueUsage(null), /invalid_shape/);
  assert.throws(() => cliResultToQueueUsage({}), /missing_usage/);

  const complete = cliResultToQueueUsage({
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0,
      subscription_coverage: 1
    }
  });
  assert.equal(complete.completeness, 'complete');
  console.log('runtime-usage-queue self-test passed');
}

if (process.argv[2] === '--self-test') {
  selfTest();
} else if (import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.length === 3) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readBounded(process.argv[2]));
    const cli = JSON.parse(text);
    const result = cliResultToQueueUsage(cli);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (e) {
    const category = e.category || (e instanceof SyntaxError ? 'invalid_json' : 'usage_extract_failed');
    console.error(category);
    process.exitCode = 1;
  }
} else if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.error('usage: runtime-usage-queue.mjs PATH | --self-test');
  process.exitCode = 1;
}