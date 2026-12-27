#!/usr/bin/env node
// Aggregate bounded FACTORY_USAGE_LEDGER JSONL into one queue usage object.
// node docs/tools/dispatch-usage-queue.mjs --ledger PATH --task F-000 --role I \
//   --since 2026-12-27T00:00:00Z --until 2026-12-27T23:59:59Z
import assert from 'node:assert/strict';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { classifyUsage } from './queue-summary.mjs';

const MAX_BYTES = 1024 * 1024;
const TOKEN_KEYS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];
const TASK_ID = /^F-[0-9]+$/;
const ROLE = /^[IR]$/;

export function parseUtc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const intToken = value => Number.isInteger(value) && value >= 0 ? value : null;
const cost = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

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
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function recordMs(row) {
  const stamp = row.ended_at ?? row.started_at;
  return parseUtc(stamp);
}

function validateMatchedRow(row) {
  if (row == null || typeof row !== 'object' || Array.isArray(row)) fail('invalid_record');
  for (const key of TOKEN_KEYS) {
    if (!(key in row) || row[key] == null) continue;
    if (!Number.isInteger(row[key]) || row[key] < 0) fail('invalid_token_field');
  }
  if ('estimated_cost_usd' in row && row.estimated_cost_usd != null && cost(row.estimated_cost_usd) == null) {
    fail('invalid_reported_cost');
  }
}

function sumField(rows, key, pick) {
  const values = rows.map(r => pick(r[key]));
  if (!values.length || values.some(v => v == null)) return null;
  return values.reduce((a, b) => a + b, 0);
}

export function aggregateLedgerRecords(rows, { task, role, since, until }) {
  if (!TASK_ID.test(task) || !ROLE.test(role)) fail('invalid_arguments');
  const sinceMs = parseUtc(since);
  const untilMs = parseUtc(until);
  if (sinceMs == null || untilMs == null || untilMs < sinceMs) fail('invalid_window');
  const matched = [];
  for (const row of rows) {
    if (row?.task_id !== task || row?.role !== role) continue;
    const ms = recordMs(row);
    if (ms == null) fail('invalid_timestamp');
    if (ms < sinceMs || ms > untilMs) continue;
    validateMatchedRow(row);
    matched.push(row);
  }
  const usage = {
    input_tokens: sumField(matched, 'input_tokens', intToken),
    output_tokens: sumField(matched, 'output_tokens', intToken),
    cache_read_tokens: sumField(matched, 'cache_read_tokens', intToken),
    cache_write_tokens: sumField(matched, 'cache_write_tokens', intToken),
    reported_cost: sumField(matched, 'estimated_cost_usd', cost),
    subscription_coverage: null,
    actual_charges: null
  };
  const { label } = classifyUsage(usage);
  const explanation = matched.length === 0
    ? 'No ledger records matched the task, role, and UTC window; usage remains unknown.'
    : label === 'complete'
      ? 'Indicative summed ledger telemetry; all six F-029 fields present on every matched record.'
      : label === 'partial'
        ? 'Indicative summed ledger telemetry; some fields null because a matched record lacked a valid value.'
        : 'Indicative ledger telemetry could not be classified complete or partial.';
  return {
    usage,
    completeness: label,
    explanation,
    indicative: true,
    scope: { task, role, since, until, record_count: matched.length }
  };
}

function parseLedger(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      fail('invalid_json');
    }
    rows.push(row);
  }
  return rows;
}

function selfTest() {
  const since = '2026-12-27T18:00:00Z';
  const until = '2026-12-27T19:00:00Z';
  const base = { task_id: 'F-201', role: 'I', started_at: '2026-12-27T18:05:00Z', ended_at: '2026-12-27T18:05:30Z' };
  const rows = [
    { ...base, input_tokens: 10, output_tokens: 2, cache_read_tokens: 100, cache_write_tokens: 5, estimated_cost_usd: 0.1 },
    { ...base, task_id: 'F-201', ended_at: '2026-12-27T18:06:00Z', input_tokens: 5, output_tokens: 3, cache_read_tokens: 50, cache_write_tokens: 2, estimated_cost_usd: 0.05 },
    { ...base, task_id: 'F-202', input_tokens: 99, output_tokens: 99, cache_read_tokens: 99, cache_write_tokens: 99, estimated_cost_usd: 9 },
    { ...base, ended_at: '2026-12-27T17:59:00Z', input_tokens: 1, output_tokens: 1, cache_read_tokens: 1, cache_write_tokens: 1, estimated_cost_usd: 1 },
    { ...base, ended_at: '2026-12-27T19:01:00Z', input_tokens: 1, output_tokens: 1, cache_read_tokens: 1, cache_write_tokens: 1, estimated_cost_usd: 1 },
    { ...base, ended_at: '2026-12-27T18:07:00Z', input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, estimated_cost_usd: null }
  ];
  const summed = aggregateLedgerRecords(rows.slice(0, 2), { task: 'F-201', role: 'I', since, until });
  assert.equal(summed.scope.record_count, 2);
  assert.equal(summed.usage.input_tokens, 15);
  assert.equal(summed.usage.output_tokens, 5);
  assert.equal(summed.usage.cache_read_tokens, 150);
  assert.ok(Math.abs(summed.usage.reported_cost - 0.15) < 1e-9);
  assert.equal(summed.completeness, 'partial');
  assert.equal(summed.indicative, true);

  const filtered = aggregateLedgerRecords(rows, { task: 'F-201', role: 'I', since, until });
  assert.equal(filtered.scope.record_count, 3);
  assert.equal(filtered.usage.input_tokens, null);
  assert.equal(filtered.completeness, 'unknown');

  const zeroOnly = aggregateLedgerRecords([rows[5]], { task: 'F-201', role: 'I', since, until });
  assert.equal(zeroOnly.usage.input_tokens, null);
  assert.equal(zeroOnly.completeness, 'unknown');

  assert.throws(() => aggregateLedgerRecords([
    { ...base, input_tokens: -1, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: 0 }
  ], { task: 'F-201', role: 'I', since, until }), /invalid_token_field/);

  assert.throws(() => aggregateLedgerRecords(rows, { task: 'F-201', role: 'I', since, until: 'bad' }), /invalid_window/);
  console.log('dispatch-usage-queue self-test passed');
}

function main() {
  const { values } = parseArgs({
    options: {
      ledger: { type: 'string' },
      task: { type: 'string' },
      role: { type: 'string' },
      since: { type: 'string' },
      until: { type: 'string' },
      'self-test': { type: 'boolean' }
    }
  });
  if (values['self-test']) {
    selfTest();
    return;
  }
  const { ledger, task, role, since, until } = values;
  if (!ledger || !task || !role || !since || !until) fail('missing_arguments');
  const rows = parseLedger(readBounded(ledger));
  const result = aggregateLedgerRecords(rows, { task, role, since, until });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

function isCliEntry() {
  const entry = process.argv[1];
  return entry && fileURLToPath(import.meta.url) === resolve(entry);
}

if (process.argv.includes('--self-test')) {
  try {
    selfTest();
  } catch (e) {
    console.error(e.category || 'dispatch_usage_failed');
    process.exitCode = 1;
  }
} else if (isCliEntry()) {
  try {
    main();
  } catch (e) {
    console.error(e.category || 'dispatch_usage_failed');
    process.exitCode = 1;
  }
}