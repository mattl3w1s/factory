#!/usr/bin/env node
import { readFileSync, statSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';

const MAX_TASK_IDS = 200;
const MAX_CLAIMS = 50;
const MAX_OUTPUT_BYTES = 65536;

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

const TOKEN_KEYS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];
const ROLES = ['attempts', 'reviews', 'promotions'];
const CATEGORIES = ['docs_only', 'code_tool', 'report', 'unknown_mixed'];

function pathCategory(path) {
  if (typeof path !== 'string' || !/^[A-Za-z0-9._\/-]+$/.test(path)) return null;
  if (path.startsWith('/') || path.split('/').some(part => part === '' || part === '.' || part === '..')) return null;
  if (/\.(mjs|cjs|js|jsx|ts|tsx|sh|py)$/.test(path)) return 'code_tool';
  if (path === 'README.md' || (path.startsWith('docs/') && path.endsWith('.md'))) return 'docs_only';
  if (/^(src|web|extensions|tests|docs\/tools)\//.test(path) && !path.endsWith('.md')) return 'code_tool';
  return null;
}

export function deliveryCategory(task, role, rec) {
  if (task?.kind === 'report') return 'report';
  if (task?.kind !== 'code') return 'unknown_mixed';
  const promotion = role === 'promotions';
  const sha = promotion ? rec?.integrated_sha : rec?.candidate?.head_sha;
  const paths = promotion ? rec?.paths : rec?.candidate?.changed_paths;
  if (typeof sha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(sha)) return 'unknown_mixed';
  if (!Array.isArray(paths) || !paths.length) return 'unknown_mixed';
  const first = pathCategory(paths[0]);
  return first && paths.every(path => pathCategory(path) === first) ? first : 'unknown_mixed';
}

function emptyTokenTotals() {
  const cell = () => ({
    records: 0,
    ...Object.fromEntries(TOKEN_KEYS.map(key => [key, { known: 0, unknown: 0, sum: null }]))
  });
  return {
    scope: 'all recorded records; --as-of and --since do not filter token totals',
    ...Object.fromEntries(ROLES.map(role => [role, Object.fromEntries(CATEGORIES.map(c => [c, cell()]))])),
    notes: [
      'sums cover recorded usage snapshots only, including failed and retried attempts',
      'sum is null when nothing was measured; unknown records are not zero',
      'cache read and cache write are separate from input tokens',
      'totals are not complete usage, cost or remaining subscription quota'
    ]
  };
}

function addTokens(totals, role, task, rec) {
  const cell = totals[role][deliveryCategory(task, role, rec)];
  cell.records++;
  for (const key of TOKEN_KEYS) {
    const value = rec?.usage?.[key];
    const field = cell[key];
    if (!Number.isSafeInteger(value) || value < 0) {
      field.unknown++;
      continue;
    }
    field.known++;
    field.sum = (field.sum ?? 0) + value;
  }
}

// Noncanonical cache keys are reported beside the token totals, never added to them.
const CACHE_ALIASES = [
  ['cache_read_tokens', 'cache_read_input_tokens'],
  ['cache_write_tokens', 'cache_creation_input_tokens']
];

const isTokenCount = value => Number.isSafeInteger(value) && value >= 0;

// Reported route only. Require an affirmative explicit label or a complete
// observed routing spelling; unrecognized free-text qualifiers fail closed.
// Neither worker ID, provider, subscription nor generic native/Linux wording
// establishes a host. The allowlists are case-insensitive and trim outer space
// only; new route spellings remain unknown until deliberately reviewed.
const ROUTES = ['reported_cloud', 'reported_owner_laptop', 'unknown_ambiguous'];
const CLOUD_LABELS = new Set([
  'cloud', 'cursor-cloud', 'cloud worker', 'cloud agent', 'cloud linux',
  'cloud execution', 'linux cloud checkout',
  'connected github cloud agent and cloud shell',
  'independent connected github cloud agent with isolated linux shell',
  'connected github and independent cloud shell',
  'cloud connected github worker; local linux scratch validation',
  'connected github and independently cloned cloud linux checkout',
  'cloud agent with connected github and detached public repository checkout',
  'connected github and cloud shell',
  'connected github and linux cloud shell',
  'connected github, verified tls git checkout and independent cloud linux node/python shell',
  'cloud checkout and connected github',
  'connected github and isolated linux cloud shell with trusted ca',
  'connected github plus independent isolated cloud linux shell',
  'connected github and isolated linux cloud shell',
  'connected github and verified tls linux cloud git checkout',
  'connected github and independent verified tls linux cloud git checkout',
  'connected github non-force expected-ref update and independent linux cloud git checkout',
  'connected github and verified tls linux cloud shell',
  'connected github and verified tls independent linux cloud git checkout',
  'cloud linux isolated checkout and connected github',
  'connected github non-force expected-ref update and independent verified tls linux cloud git checkout',
  'connected github and isolated linux cloud git checkout'
]);
const LAPTOP_LABELS = new Set([
  'owner laptop', 'owner_laptop', 'owner-laptop',
  'cursor-native-laptop', 'claude-native-laptop',
  'cursor-native-laptop-after-claude-dispatch-permission-block',
  'cursor-native-laptop; claude subscription preflight passed; pi not used as worker backend',
  'cursor-native-laptop; claude plan-only preflight ready; no live inference',
  'cursor-native-laptop; smoke via official claude code 2.1.358 plan-only wrapper',
  'cursor-native-laptop; claude plan-only preflight passed; no live smoke',
  'cursor-native-laptop; synthetic wrapper checks only',
  'cursor-native-laptop; smoke via official claude code 2.1.358 plan-only sonnet wrapper',
  'cursor-native-laptop; claude plan-only preflight ready; no live smoke',
  'cursor-native-laptop; poll backend claude selected but idle path invoked no model',
  'cursor-native-laptop; idle polls selected claude backend but invoked no model',
  'cursor-native-laptop; deterministic checks only; claude inference not invoked',
  'cursor-native-laptop; claude plan-only first-party subscription',
  'cursor-native-laptop; factory_execution_host=owner_laptop; factory_worker_backend=claude; factory_claude_plan_only=1',
  'claude-native-laptop (factory_worker_backend=claude, factory_execution_host=owner_laptop)',
  'claude-native-laptop (factory_worker_backend=claude, factory_execution_host=owner_laptop, factory_claude_plan_only=1)',
  'official claude code first-party subscription, headless sdk-cli, owner_laptop',
  'official claude code first-party subscription, owner laptop',
  'official claude code first-party subscription, headless, owner_laptop',
  'native claude code on owner laptop',
  'native claude code on owner_laptop',
  // These report host affirmatively, while explicitly disclaiming billing/launch verification.
  'native claude code on owner laptop; subscription preflight firstparty pro; extra usage operator-confirmed disabled, not independently verified',
  'native claude code on owner laptop; subscription preflight firstparty pro before claim; extra usage operator-confirmed disabled, not independently verified',
  'native claude code session on owner laptop; the plan-only wrapper did not launch this session',
  'native claude code session on the owner laptop; subscription preflight and billing route not run or observed by this session'
]);

function routeLabel(value) {
  if (typeof value !== 'string' || value.length > 1024) return 'unknown_ambiguous';
  const label = value.trim().toLowerCase();
  return CLOUD_LABELS.has(label) ? 'reported_cloud' :
    LAPTOP_LABELS.has(label) ? 'reported_owner_laptop' : 'unknown_ambiguous';
}

export function reportedRoute(rec) {
  // Both provenance spellings occur in historical records. Do not prefer one
  // over a conflicting or ambiguous second reported route.
  const routes = [rec?.provenance?.routing, rec?.agent_provenance?.routing]
    .filter(value => value != null).map(routeLabel);
  return routes.length && routes.every(route => route === routes[0]) ? routes[0] : 'unknown_ambiguous';
}

function emptyRoutingCoverage() {
  const cell = () => ({
    records: 0, records_with_any_known_token: 0, records_without_known_tokens: 0,
    ...Object.fromEntries(TOKEN_KEYS.map(key => [key, { known: 0, unknown: 0 }]))
  });
  return {
    scope: 'all recorded records; --as-of and --since do not filter routing coverage',
    ...Object.fromEntries(ROLES.map(role => [role, Object.fromEntries(ROUTES.map(route => [route, cell()]))])),
    notes: [
      'reported provenance labels only; exact explicit labels or recognized complete observed spellings, not arbitrary host mentions',
      'missing, conflicting, uncertain or unrecognized host labels are unknown; native subscription alone does not identify host',
      'counts only; canonical nonnegative safe-integer token fields including zero are known; aliases excluded',
      'not verified execution route, usage totals, quota, billing or performance'
    ]
  };
}

function addRoutingCoverage(coverage, role, rec) {
  const cell = coverage[role][reportedRoute(rec)];
  cell.records++;
  let anyKnown = false;
  for (const key of TOKEN_KEYS) {
    const known = isTokenCount(rec?.usage?.[key]);
    cell[key][known ? 'known' : 'unknown']++;
    anyKnown ||= known;
  }
  cell[anyKnown ? 'records_with_any_known_token' : 'records_without_known_tokens']++;
}

function emptyAliasCell() {
  return {
    records_with_alias: 0,
    ...Object.fromEntries(CACHE_ALIASES.map(([, alias]) => [alias, {
      known: 0, null: 0, invalid: 0, sum: null,
      alias_only: 0, both_equal: 0, both_conflicting: 0, canonical_invalid: 0
    }]))
  };
}

function emptyAliasDiagnostic() {
  return {
    ...Object.fromEntries(ROLES.map(role => [role, {}])),
    notes: [
      'noncanonical cache keys as recorded; separate from token_totals, do not add the two',
      'alias_only, both_equal, both_conflicting and canonical_invalid split the known alias values by canonical field',
      'sum is null when nothing was measured; not a provider quota or cost estimate'
    ]
  };
}

function addCacheAliases(diagnostic, role, task, rec) {
  const usage = rec?.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return;
  const present = CACHE_ALIASES.filter(([, alias]) => Object.hasOwn(usage, alias));
  if (!present.length) return;
  const cell = diagnostic[role][deliveryCategory(task, role, rec)] ??= emptyAliasCell();
  cell.records_with_alias++;
  for (const [canonicalKey, aliasKey] of present) {
    const value = usage[aliasKey];
    const field = cell[aliasKey];
    if (value == null) {
      field.null++;
      continue;
    }
    if (!isTokenCount(value)) {
      field.invalid++;
      continue;
    }
    field.known++;
    field.sum = (field.sum ?? 0) + value;
    const canonical = usage[canonicalKey];
    if (canonical == null) field.alias_only++;
    else if (!isTokenCount(canonical)) field.canonical_invalid++;
    else if (canonical === value) field.both_equal++;
    else field.both_conflicting++;
  }
}

// Opt-in window over recorded snapshots, filtered by each record's own timestamp.
const WINDOW_TIMESTAMPS = { attempts: 'submitted_at', reviews: 'reviewed_at', promotions: 'promoted_at' };

// Stricter than parseUtc: Date.parse rolls 02-30 or 24:00 into the next day.
function parseWindowUtc(value) {
  const ms = parseUtc(value);
  return ms != null && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : null;
}

function windowError(code) {
  return Object.assign(new Error(code), { code });
}

function emptyWindow({ since, asOf }) {
  if (since == null || asOf == null) throw windowError('window_requires_since_and_as_of');
  const sinceMs = parseWindowUtc(since);
  const asOfMs = parseWindowUtc(asOf);
  if (sinceMs == null || asOfMs == null) throw windowError('invalid_window_timestamp');
  if (sinceMs > asOfMs) throw windowError('reversed_window');
  const totals = {
    ...emptyTokenTotals(),
    scope: 'records whose own timestamp is inside [since, as_of], both ends inclusive',
    since,
    as_of: asOf,
    timestamp_fields: WINDOW_TIMESTAMPS,
    excluded: Object.fromEntries(ROLES.map(role =>
      [role, { outside_window: 0, missing_timestamp: 0, invalid_timestamp: 0 }])),
    notes: [
      'each snapshot is selected by when it was recorded; its tokens may have been used before the window',
      'snapshots are not whole sessions, billed cost, quota or consumption during the window',
      'sum is null when nothing was measured; unknown records are not zero',
      'noncanonical cache keys are never added to these sums; in-window values are in this object\'s cache_alias_diagnostic, omitted when none'
    ]
  };
  return { sinceMs, asOfMs, totals, aliases: emptyAliasDiagnostic() };
}

function addWindowRecord(window, role, task, rec) {
  const value = rec?.[WINDOW_TIMESTAMPS[role]];
  const excluded = window.totals.excluded[role];
  if (value == null) {
    excluded.missing_timestamp++;
    return;
  }
  const ms = parseWindowUtc(value);
  if (ms == null) excluded.invalid_timestamp++;
  else if (!inWindow(ms, window.sinceMs, window.asOfMs)) excluded.outside_window++;
  else {
    addTokens(window.totals, role, task, rec);
    addCacheAliases(window.aliases, role, task, rec);
  }
}

function emptyWindowRouting({ since, asOf }) {
  if (since == null || asOf == null) throw windowError('window_requires_since_and_as_of');
  const sinceMs = parseWindowUtc(since);
  const asOfMs = parseWindowUtc(asOf);
  if (sinceMs == null || asOfMs == null) throw windowError('invalid_window_timestamp');
  if (sinceMs > asOfMs) throw windowError('reversed_window');
  return {
    sinceMs,
    asOfMs,
    coverage: {
      ...emptyRoutingCoverage(),
      scope: 'records whose own timestamp is inside [since, as_of], both ends inclusive',
      since,
      as_of: asOf,
      timestamp_fields: WINDOW_TIMESTAMPS,
      excluded: Object.fromEntries(ROLES.map(role =>
        [role, { outside_window: 0, missing_timestamp: 0, invalid_timestamp: 0 }])),
      notes: [
        'same inclusive per-role timestamp selection as --window-token-totals',
        'reported provenance labels only; same classification as --reported-routing-coverage',
        'missing, conflicting, uncertain or unrecognized host labels are unknown_ambiguous',
        'counts only; canonical token fields including measured zero are known; aliases excluded',
        'recorded window timestamps are not actual usage-time, quota, billing or verified execution route'
      ]
    }
  };
}

function addWindowRoutingRecord(windowRouting, role, task, rec) {
  const value = rec?.[WINDOW_TIMESTAMPS[role]];
  const excluded = windowRouting.coverage.excluded[role];
  if (value == null) {
    excluded.missing_timestamp++;
    return;
  }
  const ms = parseWindowUtc(value);
  if (ms == null) excluded.invalid_timestamp++;
  else if (!inWindow(ms, windowRouting.sinceMs, windowRouting.asOfMs)) excluded.outside_window++;
  else addRoutingCoverage(windowRouting.coverage, role, rec);
}

const hasAliasCells = diagnostic => ROLES.some(role => Object.keys(diagnostic[role]).length);

const VALID_STATUS = new Set([
  'blocked', 'ready', 'claimed', 'submitted', 'review_ready', 'reviewing',
  'reviewed', 'promotion_ready', 'promoting', 'promoted', 'complete', 'awaiting_approval'
]);
const SAFE_QUEUE_TASK_ID = /^F-[0-9]+$/;

export function publicTaskId(id) {
  if (typeof id !== 'string' || id.length > 64 || !SAFE_QUEUE_TASK_ID.test(id)) return null;
  return id;
}

function publicStatusKey(status) {
  return typeof status === 'string' && VALID_STATUS.has(status) ? status : 'unknown';
}

export function parseUtc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function inWindow(ms, sinceMs, asOfMs) {
  if (ms == null) return false;
  if (ms > asOfMs) return false;
  if (sinceMs != null && ms < sinceMs) return false;
  return true;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/;
const SAFE_WORKER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const objectRecord = value => value != null && typeof value === 'object' && !Array.isArray(value);
const fullCommitSha = value => typeof value === 'string' && FULL_COMMIT_SHA.test(value);
const validWorker = value => typeof value === 'string' && SAFE_WORKER_ID.test(value);
const owns = (value, key) => objectRecord(value) && Object.hasOwn(value, key);

// Check only the presence of recorded command evidence, never infer outcomes
// from command/expected/observed prose. The terminal event supplies the explicit
// outcome; neither the event nor this parser attests that checks actually ran.
function hasRecordedChecks(record) {
  return Array.isArray(record?.commands) && record.commands.length > 0 &&
    record.commands.every(check => objectRecord(check) &&
      ['command', 'expected', 'observed'].every(key => typeof check[key] === 'string' && check[key].trim().length > 0));
}

function structuredCompletionStart(task, row, attempts, reviews) {
  const terminal = row.terminal_evidence;
  if (!objectRecord(terminal) || terminal.schema !== 1 ||
      terminal.actor_role !== 'C' || terminal.event !== 'task_complete' ||
      terminal.verification_outcome !== 'passed' || row.agent_provenance?.role !== 'C' ||
      !objectRecord(terminal.pins)) return null;

  const attempt = attempts.at(-1);
  const review = reviews.at(-1);
  const head = attempt?.candidate?.head_sha;
  if (!fullCommitSha(head) || review?.candidate?.head_sha !== head ||
      review?.role !== 'R' || review.verdict !== 'approve' ||
      !validWorker(attempt?.worker_id) || !validWorker(review.worker_id) ||
      review.worker_id === attempt.worker_id || !hasRecordedChecks(review)) return null;

  const pins = terminal.pins;
  const pinKeys = Object.keys(pins);
  if (pinKeys.length !== 1) return null;
  if (task.kind === 'code') {
    const promotion = task.promotion;
    if (!fullCommitSha(pins.code_integrated_sha) ||
        promotion?.integrated_sha !== pins.code_integrated_sha ||
        promotion.reviewed_head !== head || promotion.role !== 'R' ||
        !validWorker(promotion.worker_id) || promotion.worker_id === attempt.worker_id ||
        !hasRecordedChecks(promotion)) return null;
    return promotion.promoted_at;
  }
  if (task.kind === 'report' && task.promotion == null &&
      pins.report_reviewed_head_sha === head) return review.reviewed_at;
  return null;
}

function completionDates(task, attempts, reviews) {
  const rows = Array.isArray(task.history) ? task.history : [];
  // Presence (even null/malformed) opts into the structured contract. Latest
  // array entry wins, not latest timestamp; do not search for an older success
  // or fall back to legacy prose after a structured denial or invalid record.
  const structured = rows.findLast(row => owns(row, 'terminal_evidence'));
  if (structured) {
    return {
      source: 'structured',
      completeDate: structured.date,
      startDate: structuredCompletionStart(task, structured, attempts, reviews)
    };
  }
  const legacy = rows.findLast(row => row && typeof row.reason === 'string' && /^(Accept|Complete)/.test(row.reason));
  return {
    source: 'legacy',
    completeDate: legacy?.date,
    startDate: task.promotion ? task.promotion.promoted_at : reviews.at(-1)?.reviewed_at
  };
}

export function summarizeDelivery(queue, { asOf, since, completionEvidenceCoverage } = {}) {
  const asOfMs = parseUtc(asOf);
  if (asOfMs == null) throw new Error('Invalid --as-of.');
  const sinceMs = since == null ? null : parseUtc(since);
  if (since != null && sinceMs == null) throw new Error('Invalid --since.');
  const tasks = Array.isArray(queue?.tasks) ? queue.tasks : [];
  const flags = [];
  let invalid_entries = 0;
  let completed_reports = 0;
  let promoted_code = 0;
  let submissions = 0;
  let reviews = 0;
  let promotions = 0;
  const submittedToReviewed = [];
  const reviewedToIntegrated = [];
  const integratedToComplete = [];
  const evidence = completionEvidenceCoverage ? {
    window: { structured: 0, legacy: 0 },
    snapshot: { valid_structured: 0, valid_legacy: 0, unknown_structured: 0, unknown_legacy: 0 }
  } : null;
  const claims = [];

  for (const task of tasks) {
    if (!task || typeof task !== 'object') {
      invalid_entries++;
      continue;
    }
    const idOk = typeof task.id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(task.id);
    const statusOk = typeof task.status === 'string' && VALID_STATUS.has(task.status);
    if (!idOk || !statusOk) {
      invalid_entries++;
      flags.push('invalid_task_entry');
      continue;
    }
    const displayId = publicTaskId(task.id);
    if (task.status === 'complete' && task.kind === 'report') completed_reports++;
    if (task.status === 'complete' && task.kind === 'code' && task.promotion && task.promotion.integrated_sha) promoted_code++;

    for (const rec of task.attempts || []) {
      const ms = parseUtc(rec && rec.submitted_at);
      if (rec && rec.submitted_at != null && ms == null) {
        flags.push(displayId ? displayId + ':invalid_submitted_at' : 'invalid_submitted_at');
      }
      if (inWindow(ms, sinceMs, asOfMs)) submissions++;
    }
    for (const rec of task.reviews || []) {
      const ms = parseUtc(rec && rec.reviewed_at);
      if (rec && rec.reviewed_at != null && ms == null) {
        flags.push(displayId ? displayId + ':invalid_reviewed_at' : 'invalid_reviewed_at');
      }
      if (inWindow(ms, sinceMs, asOfMs)) reviews++;
    }
    if (task.promotion) {
      const ms = parseUtc(task.promotion.promoted_at);
      if (task.promotion.promoted_at != null && ms == null) {
        flags.push(displayId ? displayId + ':invalid_promoted_at' : 'invalid_promoted_at');
      }
      if (inWindow(ms, sinceMs, asOfMs)) promotions++;
    }

    const attempts = Array.isArray(task.attempts) ? task.attempts : [];
    const reviewRows = Array.isArray(task.reviews) ? task.reviews : [];
    for (const review of reviewRows) {
      const head = review && review.candidate && review.candidate.head_sha;
      const reviewedMs = parseUtc(review && review.reviewed_at);
      if (!head || reviewedMs == null) {
        if (review && review.reviewed_at != null && reviewedMs == null) {
          flags.push(displayId ? displayId + ':invalid_reviewed_at' : 'invalid_reviewed_at');
        }
        continue;
      }
      const match = [...attempts].reverse().find(a => a && a.candidate && a.candidate.head_sha === head);
      if (!match) {
        flags.push(displayId ? displayId + ':unmatched_review_sha' : 'unmatched_review_sha');
        continue;
      }
      const submittedMs = parseUtc(match.submitted_at);
      if (submittedMs == null) continue;
      if (reviewedMs < submittedMs) {
        flags.push(displayId ? displayId + ':out_of_order_review' : 'out_of_order_review');
        continue;
      }
      if (inWindow(reviewedMs, sinceMs, asOfMs)) submittedToReviewed.push(reviewedMs - submittedMs);
    }

    if (task.promotion && task.promotion.reviewed_head) {
      const review = [...reviewRows].reverse().find(r => r && r.candidate && r.candidate.head_sha === task.promotion.reviewed_head);
      const reviewedMs = parseUtc(review && review.reviewed_at);
      const promotedMs = parseUtc(task.promotion.promoted_at);
      if (reviewedMs != null && promotedMs != null) {
        if (promotedMs < reviewedMs) {
          flags.push(displayId ? displayId + ':out_of_order_promotion' : 'out_of_order_promotion');
        }
        else if (inWindow(promotedMs, sinceMs, asOfMs)) reviewedToIntegrated.push(promotedMs - reviewedMs);
      }
    }

    if (task.status === 'complete') {
      const { source, completeDate, startDate } = completionDates(task, attempts, reviewRows);
      const completeMs = parseWindowUtc(completeDate);
      const startMs = parseWindowUtc(startDate);
      if (completeDate != null && completeMs == null) {
        flags.push(displayId ? displayId + ':invalid_complete_at' : 'invalid_complete_at');
      }
      const validInterval = startMs != null && completeMs != null && completeMs >= startMs;
      if (evidence) evidence.snapshot[(validInterval ? 'valid_' : 'unknown_') + source]++;
      if (startMs != null && completeMs != null) {
        if (completeMs < startMs) {
          flags.push(displayId ? displayId + ':out_of_order_complete' : 'out_of_order_complete');
        }
        else if (inWindow(completeMs, sinceMs, asOfMs)) {
          integratedToComplete.push(completeMs - startMs);
          if (evidence) evidence.window[source]++;
        }
      }
    }

    if (task.claim && typeof task.claim === 'object') {
      const claimedMs = parseUtc(task.claim.claimed_at);
      const heartbeatMs = parseUtc(task.claim.heartbeat_at);
      if (task.claim.claimed_at != null && claimedMs == null) {
        flags.push(displayId ? displayId + ':invalid_claimed_at' : 'invalid_claimed_at');
      }
      if (task.claim.heartbeat_at != null && heartbeatMs == null) {
        flags.push(displayId ? displayId + ':invalid_heartbeat_at' : 'invalid_heartbeat_at');
      }
      if (displayId) {
        claims.push({
          task_id: displayId,
          claim_age_ms: claimedMs == null ? null : Math.max(0, asOfMs - claimedMs),
          heartbeat_age_ms: heartbeatMs == null ? null : Math.max(0, asOfMs - heartbeatMs)
        });
      }
    }
  }

  return {
    as_of: asOf,
    since: since || null,
    completed_reports,
    promoted_code,
    submissions,
    reviews,
    promotions,
    submitted_to_reviewed: { known: submittedToReviewed.length, median_ms: median(submittedToReviewed) },
    reviewed_to_integrated: { known: reviewedToIntegrated.length, median_ms: median(reviewedToIntegrated) },
    integrated_to_complete: { known: integratedToComplete.length, median_ms: median(integratedToComplete) },
    ...(evidence ? { completion_evidence_coverage: evidence } : {}),
    claims,
    invalid_entries,
    flags: [...new Set(flags)].slice(0, 50),
    notes: [
      'unknown timestamps are omitted from latency',
      'claim age does not authorize reassignment',
      'delivery counts are not quota or charges'
    ]
  };
}

export function summarizeQueue(queue, options = {}) {
  if (options.completionEvidenceCoverage && !options.asOf) throw new Error('delivery_requires_as_of');
  const tasks = Array.isArray(queue?.tasks) ? queue.tasks : [];
  const status_counts = Object.create(null);
  const task_ids = [];
  const attempts = emptyBucket();
  const reviews = emptyBucket();
  const promotions = emptyBucket();
  const tokens = options.tokenTotals ? emptyTokenTotals() : null;
  const aliases = tokens ? emptyAliasDiagnostic() : null;
  const window = options.windowTokenTotals ? emptyWindow(options) : null;
  const routing = options.reportedRoutingCoverage ? emptyRoutingCoverage() : null;
  const windowRouting = options.windowReportedRoutingCoverage ? emptyWindowRouting(options) : null;
  const addUsage = (role, task, rec) => {
    if (routing) addRoutingCoverage(routing, role, rec);
    if (tokens) {
      addTokens(tokens, role, task, rec);
      addCacheAliases(aliases, role, task, rec);
    }
    if (window) addWindowRecord(window, role, task, rec);
    if (windowRouting) addWindowRoutingRecord(windowRouting, role, task, rec);
  };
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const pubId = publicTaskId(typeof task.id === 'string' ? task.id : null);
    const statusKey = publicStatusKey(typeof task.status === 'string' ? task.status : null);
    status_counts[statusKey] = (status_counts[statusKey] || 0) + 1;
    if (pubId) task_ids.push(pubId);
    for (const rec of task.attempts || []) {
      addRecord(attempts, 'attempt', rec);
      addUsage('attempts', task, rec);
    }
    for (const rec of task.reviews || []) {
      addRecord(reviews, 'review', rec);
      addUsage('reviews', task, rec);
    }
    if (task.promotion) {
      addRecord(promotions, 'promotion', task.promotion);
      addUsage('promotions', task, task.promotion);
    }
  }
  const summary = {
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
  if (options.asOf) summary.delivery = summarizeDelivery(queue, options);
  if (tokens) summary.token_totals = tokens;
  if (routing) summary.reported_routing_coverage = routing;
  if (aliases && hasAliasCells(aliases)) summary.cache_alias_diagnostic = aliases;
  if (window) {
    if (hasAliasCells(window.aliases)) window.totals.cache_alias_diagnostic = window.aliases;
    summary.window_token_totals = window.totals;
  }
  if (windowRouting) summary.window_reported_routing_coverage = windowRouting.coverage;
  return boundSummary(summary);
}

function boundSummary(summary) {
  const out = { ...summary, output_truncated: false, task_ids_truncated: false };
  if (Array.isArray(out.task_ids) && out.task_ids.length > MAX_TASK_IDS) {
    out.task_ids = out.task_ids.slice(0, MAX_TASK_IDS);
    out.task_ids_truncated = true;
    out.output_truncated = true;
  }
  if (out.delivery && Array.isArray(out.delivery.claims) && out.delivery.claims.length > MAX_CLAIMS) {
    out.delivery = {
      ...out.delivery,
      claims: out.delivery.claims.slice(0, MAX_CLAIMS),
      claims_truncated: true
    };
    out.output_truncated = true;
  }
  return out;
}

function emitSummary(summary) {
  const pretty = JSON.stringify(summary, null, 2);
  if (Buffer.byteLength(pretty + '\n') > MAX_OUTPUT_BYTES) {
    const err = new Error('summary_too_large');
    err.code = 'summary_too_large';
    throw err;
  }
  return pretty;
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
      id: 'F-001',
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
  const completenessOnly = summarizeQueue({ tasks: [] });
  assert.equal('delivery' in completenessOnly, false);
  deliverySelfTest();
  console.log('queue-summary self-test: 8 checks passed');
  console.log('queue-summary delivery self-test: 11 checks passed');
  tokenSelfTest();
  console.log('queue-summary token self-test: 10 checks passed');
  cacheAliasSelfTest();
  console.log('queue-summary cache alias self-test passed');
  windowSelfTest();
  console.log('queue-summary window token self-test passed');
  routingCoverageSelfTest();
  console.log('queue-summary reported routing coverage self-test passed');
  windowRoutingCoverageSelfTest();
  console.log('queue-summary window reported routing coverage self-test passed');
  idSanitizationSelfTest();
  console.log('queue-summary id/status sanitization self-test passed');
  cliInputSelfTest();
  console.log('queue-summary CLI input sanitization self-test passed');
  completionEvidenceCoverageSelfTest();
  console.log('queue-summary completion evidence coverage self-test passed');
}

function idSanitizationSelfTest() {
  assert.equal(publicTaskId('F-178'), 'F-178');
  assert.equal(publicTaskId('F-0123'), 'F-0123');
  assert.equal(publicTaskId('T-1'), null);
  assert.equal(publicTaskId('__proto__'), null);
  assert.equal(publicTaskId('constructor'), null);
  assert.equal(publicTaskId('F-not-digits'), null);
  assert.equal(publicTaskId(null), null);

  const mixed = summarizeQueue({
    tasks: [
      { id: '__proto__', status: 'ready' },
      { id: 'constructor', status: 'evil_status' },
      { id: 'F-010', status: 'complete', attempts: [{ usage: { input_tokens: 1 } }] },
      { id: 'not-an-id', status: 'blocked' }
    ]
  });
  assert.deepEqual(mixed.task_ids, ['F-010']);
  assert.equal(mixed.task_count, 1);
  assert.equal(mixed.status_counts.ready, 1);
  assert.equal(mixed.status_counts.unknown, 1);
  assert.equal(mixed.status_counts.complete, 1);
  assert.equal(mixed.status_counts.blocked, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(mixed.status_counts, '__proto__'), false);
  assert.equal(mixed.attempts.partial, 1);

  const unsafeClaim = summarizeDelivery({
    tasks: [{
      id: 'Evil.Id', status: 'claimed', kind: 'report',
      claim: { claimed_at: '2026-12-25T00:00:00Z', heartbeat_at: '2026-12-25T00:30:00Z' }
    }]
  }, { asOf: '2026-12-25T01:00:00Z' });
  assert.equal(unsafeClaim.claims.length, 0);
  assert.equal(JSON.stringify(unsafeClaim).includes('Evil'), false);

  const pinnedQueue = JSON.parse(readFileSync(new URL('../../coordination/queue.json', import.meta.url)));
  const baselineOpts = {
    tokenTotals: true,
    windowTokenTotals: true,
    reportedRoutingCoverage: true,
    asOf: '2026-12-27T09:00:00Z',
    since: '2026-12-20T00:00:00Z'
  };
  const pinned = emitSummary(summarizeQueue(pinnedQueue, baselineOpts));
  const pinnedWinRouting = emitSummary(summarizeQueue(pinnedQueue, {
    ...baselineOpts,
    windowReportedRoutingCoverage: true
  }));
  assert.ok(pinned.length > 0);
  assert.ok(pinnedWinRouting.length > pinned.length);
  const poisoned = summarizeQueue({
    tasks: [...pinnedQueue.tasks.slice(0, 3), {
      id: '__proto__', status: 'constructor', attempts: [{ submitted_at: '2026-12-25T00:00:00Z' }]
    }]
  }, baselineOpts);
  assert.equal(poisoned.task_ids.includes('__proto__'), false);
  assert.equal(poisoned.status_counts.constructor, undefined);
}

// Frozen F-139 comparator: since = 01:00, as-of = 02:00.
function windowSelfTest() {
  const since = '2026-12-25T01:00:00Z';
  const asOf = '2026-12-25T02:00:00Z';
  const options = { asOf, since, windowTokenTotals: true };
  const tokens = n => ({
    input_tokens: n, output_tokens: 0, cache_read_tokens: null,
    explanation: 'private /Users/secret'
  });
  const at = (field, time, usage, path = 'docs/tools/x.mjs') =>
    ({ [field]: time, worker_id: 'SECRET_WORKER', candidate: { head_sha: 'abcdef1', changed_paths: [path] }, usage });
  const inside = ['2026-12-25T01:00:00Z', '2026-12-25T01:30:00.500Z', '2026-12-25T02:00:00Z'];
  const outside = ['2026-12-25T00:59:59.999Z', '2026-12-25T02:00:00.001Z'];
  const invalid = ['yesterday', '', 0, '2026-12-25T01:30:00+00:00', '2026-12-25T01:30Z',
    '2026-12-24T24:00:00Z', '2026-11-31T01:30:00Z'];
  const rows = field => [
    ...inside.map((time, i) => at(field, time, tokens(10 ** i))),
    ...outside.map(time => at(field, time, tokens(5000))),
    ...invalid.map(time => at(field, time, tokens(5000))),
    at(field, null, tokens(5000)),
    { usage: tokens(5000) },
    null
  ];
  const promotion = (time, usage) => ({ promoted_at: time, integrated_sha: 'abcdef2', paths: ['docs/a.md'], usage });
  const queue = {
    tasks: [
      { id: 'T-a', kind: 'code', status: 'reviewed', attempts: rows('submitted_at'), reviews: rows('reviewed_at') },
      ...[...inside, ...outside, ...invalid, null].map((time, i) =>
        ({ id: 'T-p' + i, kind: 'code', status: 'complete', promotion: promotion(time, tokens(2)) }))
    ]
  };
  const before = JSON.stringify(queue);
  const out = summarizeQueue(queue, options);
  const w = out.window_token_totals;
  const field = (known, unknown, sum) => ({ known, unknown, sum });

  // boundaries are inclusive for each timestamp field; retries each count once
  for (const role of ['attempts', 'reviews']) {
    assert.deepEqual(w[role].code_tool, {
      records: 3, input_tokens: field(3, 0, 111), output_tokens: field(3, 0, 0),
      cache_read_tokens: field(0, 3, null), cache_write_tokens: field(0, 3, null)
    });
    assert.deepEqual(w.excluded[role], { outside_window: 2, missing_timestamp: 3, invalid_timestamp: 7 });
  }
  assert.deepEqual(w.promotions.docs_only.input_tokens, field(3, 0, 6));
  assert.deepEqual(w.excluded.promotions, { outside_window: 2, missing_timestamp: 1, invalid_timestamp: 7 });
  // every record is either counted or excluded
  for (const role of ROLES) {
    const counted = CATEGORIES.reduce((n, c) => n + w[role][c].records, 0);
    assert.equal(counted + Object.values(w.excluded[role]).reduce((a, b) => a + b, 0), out[role].records);
  }
  // a timestamp field belonging to another role does not count
  const wrong = summarizeQueue({ tasks: [{ id: 'T-w', attempts: [{ reviewed_at: since }],
    reviews: [{ submitted_at: since }], promotion: { reviewed_at: since } }] }, options).window_token_totals;
  for (const role of ROLES) assert.equal(wrong.excluded[role].missing_timestamp, 1);

  // mixed categories and invalid token values
  const one = usage => at('submitted_at', since, usage);
  const mixed = summarizeQueue({ tasks: [
    { id: 'T-r', kind: 'report', attempts: [one(tokens(7))] },
    { id: 'T-c', kind: 'code', attempts: [
      at('submitted_at', since, tokens(1), 'README.md'),
      at('submitted_at', since, tokens(3), 'coordination/WORKER.md'),
      one({ input_tokens: -1, output_tokens: 1.5, cache_read_tokens: '7', cache_write_tokens: 0 }),
      one(null)
    ] }
  ] }, options).window_token_totals.attempts;
  assert.equal(mixed.report.input_tokens.sum, 7);
  assert.equal(mixed.docs_only.input_tokens.sum, 1);
  assert.equal(mixed.unknown_mixed.input_tokens.sum, 3);
  assert.deepEqual(mixed.code_tool.input_tokens, field(0, 2, null));
  assert.deepEqual(mixed.code_tool.output_tokens, field(0, 2, null));
  assert.deepEqual(mixed.code_tool.cache_read_tokens, field(0, 2, null));
  assert.deepEqual(mixed.code_tool.cache_write_tokens, field(1, 1, 0));

  // aliases are windowed, reported apart and never added
  const alias = time => at('submitted_at', time, { cache_read_input_tokens: 9 });
  const aliased = summarizeQueue({ tasks: [{ id: 'T-c', kind: 'code', attempts: [alias(since), alias(outside[0])] }] },
    { ...options, tokenTotals: true });
  assert.equal(aliased.window_token_totals.cache_alias_diagnostic.attempts.code_tool.cache_read_input_tokens.sum, 9);
  assert.equal(aliased.cache_alias_diagnostic.attempts.code_tool.cache_read_input_tokens.sum, 18);
  assert.equal(aliased.window_token_totals.attempts.code_tool.cache_read_tokens.sum, null);
  assert.equal('cache_alias_diagnostic' in w, false);

  // interval validation; a single instant is allowed
  const bad = (change, code) =>
    assert.throws(() => summarizeQueue(queue, { ...options, ...change }), { code });
  bad({ since: asOf, asOf: since }, 'reversed_window');
  bad({ since: undefined }, 'window_requires_since_and_as_of');
  bad({ asOf: undefined }, 'window_requires_since_and_as_of');
  bad({ since: 'yesterday' }, 'invalid_window_timestamp');
  bad({ asOf: '2026-11-31T00:00:00Z' }, 'invalid_window_timestamp');
  assert.equal(summarizeQueue(queue, { ...options, asOf: since }).window_token_totals.attempts.code_tool.records, 1);

  // opt-in only: other output, including all-time totals, is unchanged; input is not mutated
  const all = { asOf, since, tokenTotals: true };
  const { window_token_totals, ...rest } = summarizeQueue(queue, { ...all, windowTokenTotals: true });
  assert.equal(JSON.stringify(rest), JSON.stringify(summarizeQueue(queue, all)));
  assert.deepEqual(window_token_totals, w);
  assert.equal(JSON.stringify(queue), before);
  // no record ids, identities, explanations or paths
  assert.doesNotMatch(JSON.stringify(w), /SECRET|private|\/Users|docs\/|abcdef|T-a|T-p/);

  // bounded on large queues with aliases in every cell
  const large = { tasks: Array.from({ length: 5000 }, (_, i) => ({
    id: 'T-' + i, kind: 'code', status: 'complete',
    attempts: [at('submitted_at', since, { input_tokens: 1, cache_read_input_tokens: 1 })]
  })) };
  const bounded = summarizeQueue(large, { ...options, tokenTotals: true });
  assert.equal(bounded.window_token_totals.attempts.code_tool.input_tokens.sum, 5000);
  assert.ok(Buffer.byteLength(emitSummary(bounded) + '\n') <= MAX_OUTPUT_BYTES);
}

function tokenSelfTest() {
  const usage = (input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) =>
    ({ input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, explanation: 'private /Users/secret' });
  const rec = (paths, u) => ({
    worker_id: 'SECRET_WORKER', prompt: 'SECRET_PROMPT',
    candidate: { head_sha: 'abcdef1', changed_paths: paths }, usage: u
  });
  const queue = {
    tasks: [
      {
        id: 'T-docs', kind: 'code', status: 'complete',
        attempts: [rec(['docs/a.md', 'README.md'], usage(1, 2, 3, 4)), rec(['docs/a.md'], usage(10, 20, null, 0))],
        reviews: [rec(['docs/a.md'], usage(0, 0, 0, 0))],
        promotion: { integrated_sha: 'abcdef2', paths: ['docs/a.md'], usage: usage(5, 6, 7, 8) }
      },
      {
        id: 'T-tool', kind: 'code', status: 'reviewed',
        attempts: [rec(['docs/tools/x.mjs'], usage(100, -1, 1.5, '7')), rec(['src/a.mjs', 'web/a.css'], null)]
      },
      { id: 'T-rep', kind: 'report', status: 'reviewed', attempts: [rec(['docs/r.md'], usage(7, 7, 7, 7))] },
      {
        id: 'T-mix', kind: 'code', status: 'reviewed',
        attempts: [
          rec(['docs/a.md', 'docs/tools/x.mjs'], usage(1, 1, 1, 1)),
          rec(undefined, usage(1, 1, 1, 1)),
          rec([], usage(1, 1, 1, 1)),
          rec(['coordination/WORKER.md'], usage(1, 1, 1, 1)),
          rec(['docs/../src/a.md'], usage(1, 1, 1, 1)),
          { candidate: { changed_paths: ['docs/a.md'] }, usage: usage(1, 1, 1, 1) },
          null
        ]
      }
    ]
  };
  const before = JSON.stringify(queue);
  const out = summarizeQueue(queue, { tokenTotals: true });
  const t = out.token_totals;
  const field = (known, unknown, sum) => ({ known, unknown, sum });

  // docs-only retries sum, with null kept apart from measured zero and cache fields separate
  assert.deepEqual(t.attempts.docs_only, {
    records: 2, input_tokens: field(2, 0, 11), output_tokens: field(2, 0, 22),
    cache_read_tokens: field(1, 1, 3), cache_write_tokens: field(2, 0, 4)
  });
  // measured zero is a known zero
  assert.deepEqual(t.reviews.docs_only.input_tokens, field(1, 0, 0));
  // promotion records use pinned promotion paths
  assert.deepEqual(t.promotions.docs_only.cache_write_tokens, field(1, 0, 8));
  // tools and code, including invalid and missing usage
  assert.equal(t.attempts.code_tool.records, 2);
  assert.deepEqual(t.attempts.code_tool.input_tokens, field(1, 1, 100));
  assert.deepEqual(t.attempts.code_tool.output_tokens, field(0, 2, null));
  assert.deepEqual(t.attempts.code_tool.cache_read_tokens, field(0, 2, null));
  assert.deepEqual(t.attempts.code_tool.cache_write_tokens, field(0, 2, null));
  // reports stay reports even with docs paths
  assert.deepEqual(t.attempts.report.input_tokens, field(1, 0, 7));
  // mixed, missing, empty, other, unsafe, unpinned and null records
  assert.equal(t.attempts.unknown_mixed.records, 7);
  assert.deepEqual(t.attempts.unknown_mixed.input_tokens, field(6, 1, 6));
  // empty cells are null, not zero, and per-role counts match the completeness buckets
  assert.deepEqual(t.reviews.report.input_tokens, field(0, 0, null));
  for (const role of ROLES) {
    assert.equal(CATEGORIES.reduce((n, c) => n + t[role][c].records, 0), out[role].records);
  }
  // no mutation, and default output is unchanged apart from the opt-in key
  assert.equal(JSON.stringify(queue), before);
  const { token_totals, ...rest } = out;
  assert.equal(JSON.stringify(rest), JSON.stringify(summarizeQueue(queue)));
  // no raw explanations, prompts, identities or paths
  assert.doesNotMatch(JSON.stringify(token_totals), /SECRET|private|\/Users|docs\/|src\/|abcdef/);
  // bounded on large queues
  const large = { tasks: Array.from({ length: 5000 }, (_, i) => ({ ...queue.tasks[0], id: 'T-' + i })) };
  const bounded = summarizeQueue(large, { asOf: '2026-12-25T00:00:00Z', tokenTotals: true });
  assert.equal(bounded.token_totals.attempts.docs_only.input_tokens.sum, 55000);
  assert.ok(Buffer.byteLength(emitSummary(bounded) + '\n') <= MAX_OUTPUT_BYTES);
}

function cacheAliasSelfTest() {
  const read = 'cache_read_input_tokens';
  const write = 'cache_creation_input_tokens';
  const rec = (path, usage) => ({ candidate: { head_sha: 'abcdef1', changed_paths: [path] }, usage });
  const code = usage => rec('docs/tools/x.mjs', usage);
  const run = attempts => summarizeQueue(
    { tasks: [{ id: 'T-a', kind: 'code', status: 'reviewed', attempts }] }, { tokenTotals: true });
  const cell = attempts => run(attempts).cache_alias_diagnostic.attempts.code_tool;
  const field = counts => ({ ...emptyAliasCell()[read], ...counts });

  const only = run([code({ [read]: 5, [write]: 0, explanation: 'private /Users/secret' })]);
  assert.deepEqual(only.cache_alias_diagnostic.attempts.code_tool[read], field({ known: 1, sum: 5, alias_only: 1 }));
  assert.deepEqual(only.cache_alias_diagnostic.attempts.code_tool[write], field({ known: 1, sum: 0, alias_only: 1 }));
  assert.deepEqual(only.token_totals.attempts.code_tool.cache_read_tokens, { known: 0, unknown: 1, sum: null });
  assert.equal(only.attempts.unknown, 1);
  assert.doesNotMatch(JSON.stringify(only.cache_alias_diagnostic), /private \/Users|x\.mjs|abcdef|T-a/);

  assert.equal('cache_alias_diagnostic' in run([code({ cache_read_tokens: 1 }), code(null), code([]), {}, null]), false);
  assert.equal('cache_alias_diagnostic' in summarizeQueue({ tasks: [] }), false);
  assert.equal('cache_alias_diagnostic' in summarizeQueue(
    { tasks: [{ id: 'T-a', attempts: [code({ [read]: 1 })] }] }), false);

  const overlap = cell([
    code({ cache_read_tokens: 3, [read]: 3 }),
    code({ cache_read_tokens: 4, [read]: 9 }),
    code({ cache_read_tokens: -1, [read]: 2 }),
    code({ cache_read_tokens: null, [read]: 1 })
  ]);
  assert.deepEqual(overlap[read], field({ known: 4, sum: 15, alias_only: 1, both_equal: 1, both_conflicting: 1, canonical_invalid: 1 }));
  assert.deepEqual(overlap[write], field({}));

  const bad = cell([-1, 1.5, Infinity, NaN, '7', null].map(value => code({ [read]: value, cache_read_tokens: 2 })));
  assert.equal(bad.records_with_alias, 6);
  assert.deepEqual(bad[read], field({ invalid: 5, null: 1 }));

  const mixed = summarizeQueue({
    tasks: [
      {
        id: 'T-c', kind: 'code', status: 'complete',
        attempts: [code({ [read]: 1 }), rec('docs/a.md', { [read]: 2 })],
        reviews: [code({ [write]: 4 })],
        promotion: { integrated_sha: 'abcdef2', paths: ['docs/a.md'], usage: { [read]: 8 } }
      },
      { id: 'T-r', kind: 'report', status: 'reviewed', attempts: [rec('docs/r.md', { [read]: 16 })] }
    ]
  }, { tokenTotals: true }).cache_alias_diagnostic;
  assert.equal(mixed.attempts.code_tool[read].sum, 1);
  assert.equal(mixed.attempts.docs_only[read].sum, 2);
  assert.equal(mixed.attempts.report[read].sum, 16);
  assert.equal(mixed.reviews.code_tool[write].sum, 4);
  assert.equal(mixed.promotions.docs_only[read].sum, 8);
}

function completionEvidenceCoverageSelfTest() {
  const asOf = '2026-12-27T00:01:00Z';
  const since = '2026-12-27T00:01:00Z';
  const head = 'a'.repeat(40);
  const start = '2026-12-27T00:00:00Z';
  const report = {
    id: 'F-901', kind: 'report', status: 'complete',
    attempts: [{ worker_id: 'I-a', candidate: { head_sha: head } }],
    reviews: [{ role: 'R', worker_id: 'R-b', verdict: 'approve', candidate: { head_sha: head },
      reviewed_at: start, commands: [{ command: 'fixture', expected: 'ok', observed: 'ok' }] }],
    history: [{ date: asOf, reason: 'Complete report' }]
  };
  const terminal = {
    date: asOf, agent_provenance: { role: 'C' },
    terminal_evidence: { schema: 1, actor_role: 'C', event: 'task_complete',
      verification_outcome: 'passed', pins: { report_reviewed_head_sha: head } }
  };
  const queue = { tasks: [
    report,
    { ...report, id: 'F-902', history: [terminal] },
    { ...report, id: 'F-903', history: [terminal, { date: asOf, terminal_evidence: null }] },
    { ...report, id: 'F-904', history: [] },
    { ...report, id: 'F-905', history: [{ ...terminal, date: '2026-12-27T00:02:00Z' }] },
    { ...report, id: 'F-906', history: [{ date: asOf, reason: 'Complete report' }],
      reviews: [{ ...report.reviews[0], reviewed_at: '2026-12-27T00:02:00Z' }] }
  ] };
  const normal = summarizeDelivery(queue, { asOf, since });
  const covered = summarizeDelivery(queue, { asOf, since, completionEvidenceCoverage: true });
  const { completion_evidence_coverage: evidence, ...rest } = covered;
  assert.deepEqual(rest, normal);
  assert.equal(normal.integrated_to_complete.known, 2);
  assert.deepEqual(evidence, {
    window: { structured: 1, legacy: 1 },
    snapshot: { valid_structured: 2, valid_legacy: 1, unknown_structured: 1, unknown_legacy: 2 }
  });
  assert.throws(() => summarizeQueue(queue, { completionEvidenceCoverage: true }), /delivery_requires_as_of/);
}

function deliverySelfTest() {
  const empty = summarizeDelivery({ tasks: [] }, { asOf: '2026-12-25T00:00:00Z' });
  assert.equal(empty.completed_reports, 0);
  assert.equal(empty.submitted_to_reviewed.known, 0);
  assert.equal(empty.submitted_to_reviewed.median_ms, null);

  const missing = summarizeDelivery({
    tasks: [{
      id: 'F-901', status: 'reviewed', kind: 'report',
      attempts: [{ candidate: { head_sha: 'aaa' } }],
      reviews: [{ candidate: { head_sha: 'aaa' }, reviewed_at: '2026-12-25T00:10:00Z' }]
    }]
  }, { asOf: '2026-12-25T01:00:00Z' });
  assert.equal(missing.submitted_to_reviewed.known, 0);

  const invalid = summarizeDelivery({
    tasks: [{
      id: 'F-902', status: 'reviewed', kind: 'report',
      attempts: [{ submitted_at: 'yesterday', candidate: { head_sha: 'aaa' } }],
      reviews: [{ reviewed_at: '2026-12-25T00:10:00Z', candidate: { head_sha: 'aaa' } }]
    }]
  }, { asOf: '2026-12-25T01:00:00Z' });
  assert.ok(invalid.flags.includes('F-902:invalid_submitted_at'));
  assert.equal(invalid.submitted_to_reviewed.known, 0);

  const order = summarizeDelivery({
    tasks: [{
      id: 'F-903', status: 'reviewed', kind: 'report',
      attempts: [{ submitted_at: '2026-12-25T00:20:00Z', candidate: { head_sha: 'aaa' } }],
      reviews: [{ reviewed_at: '2026-12-25T00:10:00Z', candidate: { head_sha: 'aaa' } }]
    }]
  }, { asOf: '2026-12-25T01:00:00Z' });
  assert.ok(order.flags.includes('F-903:out_of_order_review'));
  assert.equal(order.submitted_to_reviewed.known, 0);

  const revisions = summarizeDelivery({
    tasks: [{
      id: 'F-904', status: 'reviewed', kind: 'report',
      attempts: [
        { submitted_at: '2026-12-25T00:01:00Z', candidate: { head_sha: 'old' } },
        { submitted_at: '2026-12-25T00:05:00Z', candidate: { head_sha: 'new' } }
      ],
      reviews: [
        { reviewed_at: '2026-12-25T00:02:00Z', candidate: { head_sha: 'old' } },
        { reviewed_at: '2026-12-25T00:09:00Z', candidate: { head_sha: 'new' } }
      ]
    }]
  }, { asOf: '2026-12-25T01:00:00Z' });
  assert.equal(revisions.submitted_to_reviewed.known, 2);
  assert.equal(revisions.submitted_to_reviewed.median_ms, 150000);

  const unmatched = summarizeDelivery({
    tasks: [{
      id: 'F-905', status: 'reviewed', kind: 'report',
      attempts: [{ submitted_at: '2026-12-25T00:01:00Z', candidate: { head_sha: 'aaa' } }],
      reviews: [{ reviewed_at: '2026-12-25T00:10:00Z', candidate: { head_sha: 'bbb' } }]
    }]
  }, { asOf: '2026-12-25T01:00:00Z' });
  assert.ok(unmatched.flags.includes('F-905:unmatched_review_sha'));
  assert.equal(unmatched.submitted_to_reviewed.known, 0);

  const claim = summarizeDelivery({
    tasks: [{
      id: 'F-906', status: 'claimed', kind: 'report',
      claim: { claimed_at: '2026-12-25T00:00:00Z', heartbeat_at: '2026-12-25T00:30:00Z' }
    }]
  }, { asOf: '2026-12-25T01:00:00Z' });
  assert.equal(claim.claims[0].claim_age_ms, 3600000);
  assert.equal(claim.claims[0].heartbeat_age_ms, 1800000);
  assert.equal(JSON.stringify(claim).includes('reassign'), true);

  const windowed = summarizeDelivery({
    tasks: [{
      id: 'F-907', status: 'submitted', kind: 'report',
      attempts: [{ submitted_at: '2026-12-24T00:00:00Z', candidate: { head_sha: 'aaa' } }]
    }]
  }, { asOf: '2026-12-25T01:00:00Z', since: '2026-12-24T12:00:00Z' });
  assert.equal(windowed.submissions, 0);

  const zero = classifyUsage({
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
    cache_write_tokens: 0, reported_cost: 0, subscription_coverage: 0
  });
  assert.equal(zero.label, 'complete');

  const sanitized = summarizeQueue({
    tasks: [{
      id: 'F-908', status: 'complete', kind: 'report',
      prompt: 'SECRET_PROMPT',
      attempts: [{
        submitted_at: '2026-12-25T00:01:00Z',
        candidate: { head_sha: 'aaa' },
        commands: [{ command: 'secret-command' }],
        usage: { explanation: 'private /Users/secret' }
      }],
      history: [{ date: '2026-12-25T00:20:00Z', reason: 'Accept independently reviewed T-san' }]
    }]
  }, { asOf: '2026-12-25T01:00:00Z' });
  const text = JSON.stringify(sanitized);
  assert.equal(text.includes('SECRET_PROMPT'), false);
  assert.equal(text.includes('secret-command'), false);
  assert.equal(text.includes('/Users/secret'), false);

  const many = {
    tasks: Array.from({ length: 250 }, (_, i) => ({
      id: 'F-' + String(i + 1).padStart(3, '0'),
      status: 'complete',
      kind: 'report'
    }))
  };
  const bounded = summarizeQueue(many);
  assert.equal(bounded.task_count, 250);
  assert.equal(bounded.task_ids.length, MAX_TASK_IDS);
  assert.equal(bounded.task_ids_truncated, true);
  assert.equal(bounded.output_truncated, true);
  assert.equal(bounded.attempts.complete, 0);
  const pretty = emitSummary(bounded);
  assert.ok(Buffer.byteLength(pretty + '\n') <= MAX_OUTPUT_BYTES);

  const small = summarizeQueue({
    tasks: [{
      id: 'F-001', status: 'complete', kind: 'report',
      attempts: [{ usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reported_cost: 0, subscription_coverage: 0 } }]
    }]
  });
  assert.equal(small.attempts.complete, 1);
  assert.equal(small.output_truncated, false);
  assert.throws(() => emitSummary({ reminder: 'X'.repeat(70000) }), /summary_too_large/);
}

function routingCoverageSelfTest() {
  const record = (routing, usage = {}, provider = 'shared') => ({
    provenance: { routing, provider, worker_id: 'PRIVATE_WORKER' }, usage
  });
  for (const route of ['cursor-cloud', 'connected GitHub and verified TLS Linux cloud Git checkout']) {
    assert.equal(reportedRoute(record(route)), 'reported_cloud');
  }
  for (const route of ['cursor-native-laptop-after-claude-dispatch-permission-block',
    'claude-native-laptop', 'official Claude Code first-party subscription, owner laptop',
    'cursor-native-laptop; Claude plan-only preflight ready; no live inference',
    'native Claude Code session on the owner laptop; subscription preflight and billing route not run or observed by this session',
    'native Claude Code on owner_laptop']) {
    assert.equal(reportedRoute(record(route)), 'reported_owner_laptop');
  }
  for (const route of [null, '', 7, 'official Claude Code first-party subscription, plan-only',
    'connected GitHub and Linux shell', 'cloud on owner laptop', 'possibly cloud',
    'not cloud', 'non-cloud', 'owner laptop?', 'cloud route unknown',
    'cloud unavailable; local workstation execution',
    'owner laptop unavailable; remote worker execution',
    'cloud evidence only; local checkout execution',
    'owner laptop preflight failed; execution host unspecified',
    'cloud-compatible native subscription',
    'cloud support docs; execution route redacted', 'cloud or laptop', 'cloud and laptop', 'planned cloud', 'could be cloud', 'x'.repeat(1025)]) {
    assert.equal(reportedRoute(record(route)), 'unknown_ambiguous');
  }
  const legacy = { agent_provenance: { routing: 'claude-native-laptop' } };
  assert.equal(reportedRoute(legacy), 'reported_owner_laptop');
  assert.equal(reportedRoute({ ...legacy, provenance: { routing: 'cloud' } }), 'unknown_ambiguous');
  assert.equal(reportedRoute({ ...legacy, provenance: { routing: 'owner laptop' } }), 'reported_owner_laptop');
  assert.equal(reportedRoute({ ...legacy, provenance: { routing: 'unknown' } }), 'unknown_ambiguous');
  assert.equal(reportedRoute({ worker_id: 'cursor-native-laptop', provider: 'cloud' }), 'unknown_ambiguous');

  const q = { tasks: [{ id: 'T-route', kind: 'report', status: 'complete',
    attempts: [record('cloud', { input_tokens: 0, output_tokens: null, cache_read_input_tokens: 99 }),
      record('owner laptop', { input_tokens: 20, cache_read_tokens: 0 }),
      record('cloud or owner laptop', { output_tokens: 2 }), record(null)],
    reviews: [record('cloud', { input_tokens: -1, output_tokens: '0' }),
      { ...legacy, usage: { cache_write_tokens: 0 } }],
    promotion: record('official native subscription', { input_tokens: 1 })
  }] };
  const opts = { tokenTotals: true, asOf: '2026-12-26T00:00:00Z', since: '2026-12-25T00:00:00Z',
    windowTokenTotals: true };
  const before = summarizeQueue(q, opts);
  const { reported_routing_coverage: c, ...rest } = summarizeQueue(q, { ...opts, reportedRoutingCoverage: true });
  assert.equal('reported_routing_coverage' in before, false);
  assert.deepEqual(rest, before);
  assert.equal(c.attempts.reported_cloud.records, 1);
  assert.deepEqual(c.attempts.reported_cloud.input_tokens, { known: 1, unknown: 0 });
  assert.deepEqual(c.attempts.reported_cloud.output_tokens, { known: 0, unknown: 1 });
  assert.deepEqual(c.attempts.reported_cloud.cache_read_tokens, { known: 0, unknown: 1 });
  assert.equal(c.attempts.reported_owner_laptop.records, 1);
  assert.equal(c.attempts.unknown_ambiguous.records, 2);
  assert.equal(c.attempts.unknown_ambiguous.records_with_any_known_token, 1);
  assert.equal(c.attempts.unknown_ambiguous.records_without_known_tokens, 1);
  assert.equal(c.reviews.reported_cloud.records_without_known_tokens, 1);
  assert.equal(c.reviews.reported_owner_laptop.cache_write_tokens.known, 1);
  assert.equal(c.promotions.unknown_ambiguous.input_tokens.known, 1);
  for (const role of ROLES) {
    const cells = Object.values(c[role]);
    assert.equal(cells.reduce((sum, cell) => sum + cell.records, 0), before[role].records);
    for (const cell of cells) {
      assert.equal(cell.records_with_any_known_token + cell.records_without_known_tokens, cell.records);
      for (const key of TOKEN_KEYS) assert.equal(cell[key].known + cell[key].unknown, cell.records);
    }
  }
  assert.doesNotMatch(JSON.stringify(c), /PRIVATE_WORKER|shared|T-route|cache_read_input_tokens|"sum"/);
  const many = { tasks: Array.from({ length: 5000 }, () => q.tasks[0]) };
  const bounded = summarizeQueue(many, { ...opts, reportedRoutingCoverage: true });
  assert.equal(bounded.reported_routing_coverage.attempts.reported_cloud.records, 5000);
  assert.ok(Buffer.byteLength(emitSummary(bounded) + '\n') <= MAX_OUTPUT_BYTES);
}

function windowRoutingCoverageSelfTest() {
  const since = '2026-12-25T01:00:00Z';
  const asOf = '2026-12-25T02:00:00Z';
  const win = { asOf, since };
  const options = { ...win, windowReportedRoutingCoverage: true };
  const record = (routing, field, time, usage = {}) => ({
    [field]: time,
    provenance: { routing, provider: 'PRIVATE' },
    candidate: { head_sha: 'abcdef1', changed_paths: ['docs/a.md'] },
    usage
  });
  const inside = ['2026-12-25T01:00:00Z', '2026-12-25T01:30:00.500Z', '2026-12-25T02:00:00Z'];
  const outside = ['2026-12-25T00:59:59.999Z', '2026-12-25T02:00:00.001Z'];
  const invalid = ['yesterday', '2026-12-24T24:00:00Z'];
  const rows = field => [
    record('cursor-cloud', field, inside[0], { input_tokens: 1 }),
    record('owner laptop', field, inside[1], { output_tokens: 2 }),
    record('cloud or laptop', field, inside[2], {}),
    ...outside.map(time => record('cursor-cloud', field, time, { input_tokens: 9 })),
    ...invalid.map(time => record('cursor-cloud', field, time, { input_tokens: 9 })),
    record('cursor-cloud', field, null, { input_tokens: 9 }),
    null
  ];
  const queue = {
    tasks: [{
      id: 'T-wr', kind: 'report', status: 'complete',
      attempts: rows('submitted_at'),
      reviews: rows('reviewed_at'),
      promotion: { promoted_at: inside[0], integrated_sha: 'abcdef2', paths: ['docs/a.md'],
        provenance: { routing: 'connected GitHub and verified TLS Linux cloud Git checkout' },
        usage: { input_tokens: 0 } }
    }]
  };
  const before = JSON.stringify(queue);
  const out = summarizeQueue(queue, options);
  const w = out.window_reported_routing_coverage;
  for (const role of ['attempts', 'reviews']) {
    assert.equal(w[role].reported_cloud.records, 1);
    assert.equal(w[role].reported_owner_laptop.records, 1);
    assert.equal(w[role].unknown_ambiguous.records, 1);
    assert.deepEqual(w.excluded[role], { outside_window: 2, missing_timestamp: 2, invalid_timestamp: 2 });
    const counted = ROUTES.reduce((n, route) => n + w[role][route].records, 0);
    assert.equal(counted + Object.values(w.excluded[role]).reduce((a, b) => a + b, 0), out[role].records);
  }
  assert.equal(w.promotions.reported_cloud.records, 1);
  assert.deepEqual(w.excluded.promotions, { outside_window: 0, missing_timestamp: 0, invalid_timestamp: 0 });
  const wrong = summarizeQueue({ tasks: [{ id: 'T-w', attempts: [{ reviewed_at: since }],
    reviews: [{ submitted_at: since }], promotion: { reviewed_at: since } }] }, options).window_reported_routing_coverage;
  for (const role of ROLES) assert.equal(wrong.excluded[role].missing_timestamp, 1);
  const bad = (change, code) =>
    assert.throws(() => summarizeQueue(queue, { ...options, ...change }), { code });
  bad({ since: asOf, asOf: since }, 'reversed_window');
  bad({ since: undefined }, 'window_requires_since_and_as_of');
  const all = { ...win, tokenTotals: true, reportedRoutingCoverage: true, windowTokenTotals: true };
  const { window_reported_routing_coverage, ...rest } = summarizeQueue(queue, { ...all, windowReportedRoutingCoverage: true });
  assert.equal('window_reported_routing_coverage' in summarizeQueue(queue, all), false);
  assert.deepEqual(rest, summarizeQueue(queue, all));
  assert.deepEqual(window_reported_routing_coverage, w);
  assert.equal(JSON.stringify(queue), before);
  assert.doesNotMatch(JSON.stringify(w), /PRIVATE|T-wr|abcdef/);
  const many = { tasks: Array.from({ length: 5000 }, () => queue.tasks[0]) };
  const bounded = summarizeQueue(many, { ...options, ...all, windowReportedRoutingCoverage: true });
  assert.equal(bounded.window_reported_routing_coverage.attempts.reported_cloud.records, 5000);
  assert.ok(Buffer.byteLength(emitSummary(bounded) + '\n') <= MAX_OUTPUT_BYTES);
  const pinnedQueue = JSON.parse(readFileSync(new URL('../../coordination/queue.json', import.meta.url)));
  const pinned = summarizeQueue(pinnedQueue,
    { ...win, windowTokenTotals: true, reportedRoutingCoverage: true });
  const pinnedWith = summarizeQueue(pinnedQueue,
    { ...win, windowTokenTotals: true, reportedRoutingCoverage: true, windowReportedRoutingCoverage: true });
  const { window_reported_routing_coverage: drop, ...pinnedRest } = pinnedWith;
  assert.deepEqual(pinnedRest, pinned);
}

function cliInputSelfTest() {
  const marker = 'PRIVATE_CLI_INPUT_MARKER';
  const directory = mkdtempSync(join(tmpdir(), marker + '-'));
  const file = join(directory, 'queue.json');
  const script = fileURLToPath(import.meta.url);
  function invoke(args) {
    const child = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8', timeout: 15_000, maxBuffer: MAX_OUTPUT_BYTES * 2
    });
    assert.equal(child.error, undefined);
    assert.equal(child.signal, null);
    return child;
  }
  function reject(args, category) {
    const child = invoke(args);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, '');
    assert.equal(child.stderr, category + '\n');
    assert.doesNotMatch(child.stderr, /PRIVATE_CLI_INPUT_MARKER|Error:|\bat /);
  }
  try {
    reject(['--' + marker], 'invalid_arguments');
    reject(['--queue'], 'invalid_arguments');
    reject([], 'missing_queue');
    reject(['--queue', join(directory, 'missing.json')], 'queue_unreadable');
    reject(['--queue', directory], 'queue_unreadable');
    writeFileSync(file, '{"tasks": [' + marker);
    reject(['--queue', file], 'queue_invalid_json');
    for (const queue of [
      null, [], {}, { tasks: null }, { tasks: marker }, { tasks: {} },
      { tasks: [null] }, { tasks: [[]] }, { tasks: [marker] },
      ...['attempts', 'reviews', 'history'].flatMap(key =>
        [marker, {}, false, 0].map(value => ({ tasks: [{ [key]: value }] }))),
      ...[marker, [], false, 0].map(promotion => ({ tasks: [{ promotion }] }))
    ]) {
      writeFileSync(file, JSON.stringify(queue));
      reject(['--queue', file], 'queue_invalid_shape');
    }
    const valid = { tasks: [
      { id: 'F-001', status: 'ready', attempts: null, reviews: null, history: null, promotion: null },
      { id: 'F-002', status: 'ready' },
      { id: 'F-003', status: 'reviewed', attempts: [null, { usage: { input_tokens: 0 } }],
        reviews: [], history: [], promotion: { usage: null } }
    ] };
    writeFileSync(file, JSON.stringify(valid));
    reject(['--queue', file, '--since', marker], 'delivery_requires_as_of');
    reject(['--queue', file, '--as-of', marker], 'summary_failed');
    reject(['--queue', file, '--as-of', marker, '--since', marker,
      '--window-token-totals'], 'invalid_window_timestamp');
    reject(['--queue', file, '--window-reported-routing-coverage'],
      'window_requires_since_and_as_of');
    const asOf = '2026-12-27T09:00:00Z', since = '2026-12-25T00:00:00Z';
    const args = ['--queue', file, '--as-of', asOf, '--since', since,
      '--token-totals', '--window-token-totals', '--reported-routing-coverage',
      '--window-reported-routing-coverage'];
    const child = invoke(args);
    assert.equal(child.status, 0);
    assert.equal(child.stderr, '');
    const expected = emitSummary(summarizeQueue(valid, {
      asOf, since, tokenTotals: true, windowTokenTotals: true,
      reportedRoutingCoverage: true, windowReportedRoutingCoverage: true
    })) + '\n';
    assert.equal(child.stdout, expected);
    assert.doesNotMatch(child.stdout, /PRIVATE_CLI_INPUT_MARKER/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function recordObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Validate containers, not the usage/provenance of individual records. Missing
// and null legacy collections remain empty; malformed measurements inside
// records retain the existing unknown/flagged accounting semantics.
function validQueueShape(queue) {
  if (!recordObject(queue) || !Array.isArray(queue.tasks)) return false;
  return queue.tasks.every(task => recordObject(task) &&
    ['attempts', 'reviews', 'history'].every(key => task[key] == null || Array.isArray(task[key])) &&
    (task.promotion == null || recordObject(task.promotion)));
}

function cliFailure(category) {
  console.error(category);
  process.exitCode = 1;
}

// Only exact categories raised by this module may cross the CLI boundary.
const SAFE_SUMMARY_ERRORS = new Set([
  'window_requires_since_and_as_of', 'invalid_window_timestamp',
  'reversed_window', 'summary_too_large'
]);

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        queue: { type: 'string' },
        'as-of': { type: 'string' },
        since: { type: 'string' },
        'token-totals': { type: 'boolean' },
        'window-token-totals': { type: 'boolean' },
        'reported-routing-coverage': { type: 'boolean' },
        'window-reported-routing-coverage': { type: 'boolean' },
        'completion-evidence-coverage': { type: 'boolean' },
        'self-test': { type: 'boolean' }
      }
    }));
  } catch {
    return cliFailure('invalid_arguments');
  }
  if (values['self-test']) {
    try { return selfTest(); }
    catch { return cliFailure('self_test_failed'); }
  }
  if (!values.queue) return cliFailure('missing_queue');
  if ((values.since !== undefined || values['completion-evidence-coverage']) && values['as-of'] === undefined) {
    return cliFailure('delivery_requires_as_of');
  }
  if (values['as-of'] === '' || values.since === '') return cliFailure('invalid_arguments');

  let before, source;
  try {
    before = statSync(values.queue);
    if (!before.isFile()) return cliFailure('queue_unreadable');
    source = readFileSync(values.queue, 'utf8');
  } catch {
    return cliFailure('queue_unreadable');
  }

  let queue;
  try { queue = JSON.parse(source); }
  catch { return cliFailure('queue_invalid_json'); }
  if (!validQueueShape(queue)) return cliFailure('queue_invalid_shape');

  const options = values['as-of'] !== undefined ? { asOf: values['as-of'], since: values.since } : {};
  if (values['token-totals']) options.tokenTotals = true;
  if (values['window-token-totals']) options.windowTokenTotals = true;
  if (values['reported-routing-coverage']) options.reportedRoutingCoverage = true;
  if (values['window-reported-routing-coverage']) options.windowReportedRoutingCoverage = true;
  if (values['completion-evidence-coverage']) options.completionEvidenceCoverage = true;
  let pretty;
  try {
    pretty = emitSummary(summarizeQueue(queue, options));
  } catch (err) {
    return cliFailure(SAFE_SUMMARY_ERRORS.has(err?.code) ? err.code : 'summary_failed');
  }
  let after;
  try { after = statSync(values.queue); }
  catch { return cliFailure('queue_unreadable'); }
  if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) {
    return cliFailure('queue_changed');
  }
  console.log(pretty);
}

const invoked = process.argv[1] && process.argv[1].endsWith('queue-summary.mjs');
if (invoked) main();
