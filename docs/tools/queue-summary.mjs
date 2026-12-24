#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';

const KEYS = [
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'reported_cost',
  'subscription_coverage'
];

function isValidNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function classifyUsage(usage) {
  if (usage == null) return { label: 'unknown', flags: ['missing_usage'] };
  if (typeof usage !== 'object' || Array.isArray(usage)) return { label: 'unknown', flags: ['malformed_usage'] };
  const flags = [];
  let numeric = 0;
  let missing = 0;
  for (const key of KEYS) {
    if (!(key in usage) || usage[key] == null) {
      missing++;
      continue;
    }
    if (!isValidNumber(usage[key])) {
      flags.push('invalid_' + key);
      continue;
    }
    numeric++;
  }
  if (flags.length) return { label: numeric ? 'partial' : 'unknown', flags };
  if (numeric === KEYS.length) return { label: 'complete', flags };
  if (numeric > 0 && missing > 0) return { label: 'partial', flags };
  return { label: 'unknown', flags };
}

function emptyBucket() {
  return { records: 0, unknown: 0, partial: 0, complete: 0, flagged: 0, evidence_present: 0 };
}

function evidencePresent(kind, rec) {
  if (!rec || typeof rec !== 'object') return false;
  if (kind === 'attempt') return Boolean(rec.candidate && rec.candidate.head_sha);
  if (kind === 'review') return Boolean(rec.candidate && rec.candidate.head_sha);
  if (kind === 'promotion') return Boolean(rec.integrated_sha || rec.reviewed_head);
  return false;
}

function addRecord(bucket, kind, rec) {
  bucket.records++;
  const classified = classifyUsage(rec && rec.usage);
  bucket[classified.label]++;
  if (classified.flags.length) bucket.flagged++;
  if (evidencePresent(kind, rec)) bucket.evidence_present++;
}

export function summarizeQueue(queue) {
  const tasks = Array.isArray(queue?.tasks) ? queue.tasks : [];
  const status_counts = {};
  const task_ids = [];
  const attempts = emptyBucket();
  const reviews = emptyBucket();
  const promotions = emptyBucket();
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const id = typeof task.id === 'string' ? task.id : null;
    const status = typeof task.status === 'string' ? task.status : 'unknown';
    status_counts[status] = (status_counts[status] || 0) + 1;
    if (id) task_ids.push(id);
    for (const rec of task.attempts || []) addRecord(attempts, 'attempt', rec);
    for (const rec of task.reviews || []) addRecord(reviews, 'review', rec);
    if (task.promotion) addRecord(promotions, 'promotion', task.promotion);
  }
  return {
    task_count: task_ids.length,
    status_counts,
    task_ids,
    attempts,
    reviews,
    promotions,
    notes: [
      'null usage is unknown, not zero',
      'reported numeric zero is known',
      'API-equivalent cost is not a subscription charge',
      'quota remains unknown unless subscription_coverage is a valid number'
    ]
  };
}

function selfTest() {
  const unknown = classifyUsage({
    input_tokens: null, output_tokens: null, cache_read_tokens: null,
    cache_write_tokens: null, reported_cost: null, subscription_coverage: null
  });
  assert.equal(unknown.label, 'unknown');

  const partial = classifyUsage({
    input_tokens: 2, output_tokens: 4, cache_read_tokens: 0,
    cache_write_tokens: 10, reported_cost: 0.2, subscription_coverage: null
  });
  assert.equal(partial.label, 'partial');

  const knownZero = classifyUsage({
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
    cache_write_tokens: 0, reported_cost: 0, subscription_coverage: null
  });
  assert.equal(knownZero.label, 'partial');

  const complete = classifyUsage({
    input_tokens: 1, output_tokens: 1, cache_read_tokens: 0,
    cache_write_tokens: 0, reported_cost: 0, subscription_coverage: 1
  });
  assert.equal(complete.label, 'complete');

  const missing = classifyUsage(null);
  assert.equal(missing.label, 'unknown');
  assert.ok(missing.flags.includes('missing_usage'));

  const malformed = classifyUsage({ input_tokens: '2', output_tokens: -1, cache_read_tokens: Infinity });
  assert.ok(malformed.flags.length >= 1);

  const empty = summarizeQueue({ tasks: [] });
  assert.equal(empty.task_count, 0);
  assert.deepEqual(empty.task_ids, []);
  assert.equal(empty.attempts.records, 0);

  const fixture = summarizeQueue({
    tasks: [{
      id: 'T-1',
      status: 'complete',
      prompt: 'SECRET_PROMPT',
      attempts: [{
        candidate: { head_sha: 'abc' },
        commands: [{ command: 'secret-command' }],
        usage: {
          input_tokens: null, output_tokens: null, cache_read_tokens: null,
          cache_write_tokens: null, reported_cost: null, subscription_coverage: null,
          explanation: 'private explanation /Users/secret'
        }
      }],
      reviews: [{
        candidate: { head_sha: 'abc' },
        usage: {
          input_tokens: 1, output_tokens: 1, cache_read_tokens: 0,
          cache_write_tokens: 0, reported_cost: 0, subscription_coverage: 1
        }
      }],
      promotion: {
        integrated_sha: 'def',
        usage: {
          input_tokens: 2, output_tokens: 4, cache_read_tokens: 0,
          cache_write_tokens: 10, reported_cost: 0.2, subscription_coverage: null
        }
      }
    }]
  });
  const text = JSON.stringify(fixture);
  assert.equal(fixture.attempts.unknown, 1);
  assert.equal(fixture.reviews.complete, 1);
  assert.equal(fixture.promotions.partial, 1);
  assert.equal(fixture.attempts.evidence_present, 1);
  assert.equal(text.includes('SECRET_PROMPT'), false);
  assert.equal(text.includes('secret-command'), false);
  assert.equal(text.includes('/Users/secret'), false);
  assert.equal(text.includes('private explanation'), false);
  console.log('queue-summary self-test: 8 checks passed');
}

function main() {
  const { values } = parseArgs({
    options: {
      queue: { type: 'string' },
      'self-test': { type: 'boolean' }
    }
  });
  if (values['self-test']) return selfTest();
  if (!values.queue) {
    console.error('Missing --queue.');
    process.exitCode = 1;
    return;
  }
  const queue = JSON.parse(readFileSync(values.queue, 'utf8'));
  console.log(JSON.stringify(summarizeQueue(queue), null, 2));
}

const invoked = process.argv[1] && process.argv[1].endsWith('queue-summary.mjs');
if (invoked) main();
