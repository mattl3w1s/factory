#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { reportedRoute } from './queue-summary.mjs';

const VALID_STATUS = new Set([
  'blocked', 'ready', 'claimed', 'submitted', 'review_ready', 'reviewing',
  'reviewed', 'promotion_ready', 'promoting', 'promoted', 'complete', 'awaiting_approval'
]);
const ACTIVE_CLAIM_STATUS = new Set(['claimed', 'reviewing', 'promoting']);
const ACTIVE_CODE_STATUS = new Set([
  'claimed', 'submitted', 'review_ready', 'reviewing', 'reviewed', 'promotion_ready', 'promoting'
]);
const CANDIDATE_STATUS = new Set([
  'submitted', 'review_ready', 'reviewing', 'reviewed', 'promotion_ready', 'promoting', 'promoted', 'complete'
]);
const REVIEW_STATUS = new Set(['reviewed', 'promotion_ready', 'promoting', 'promoted', 'complete']);
const PROMOTION_STATUS = new Set(['promoted', 'complete']);
const APPROVAL_STATUS = new Set(['promotion_ready', 'promoting', 'promoted', 'complete']);
const SAFE_ID = /^F-[0-9]+$/;
const SAFE_SHA = /^[0-9a-f]{40}$/;
const STALE_HEARTBEAT_MS = 15 * 60 * 1000;

export function parseUtc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const parsed = new Date(ms);
  if (parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() + 1 !== month
    || parsed.getUTCDate() !== day
    || parsed.getUTCHours() !== hour
    || parsed.getUTCMinutes() !== minute
    || parsed.getUTCSeconds() !== second) return null;
  return ms;
}

function validWorkerId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function safeId(value) {
  return typeof value === 'string' && SAFE_ID.test(value) ? value : null;
}

function add(list, severity, code, taskId) {
  const row = { severity, code };
  const id = safeId(taskId);
  if (id) row.task_id = id;
  list.push(row);
}

function latest(rows) {
  return Array.isArray(rows) && rows.length ? rows[rows.length - 1] : null;
}

function pathOverlap(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  if (a === b) return true;
  const left = a.endsWith('/') ? a : a + '/';
  const right = b.endsWith('/') ? b : b + '/';
  return a.startsWith(right) || b.startsWith(left);
}

// Metadata paths must be well-formed relative Git paths, not normalized or
// resolved against the audit host. Only a trailing slash in an allowed rule
// denotes a directory. Symmetric overlap remains for active-scope collisions.
function reservedGitSegment(part) {
  return typeof part === 'string' && /^(?:\.git)(?:\s|$)/i.test(part);
}

export function validPath(path, allowDirectory = false) {
  if (typeof path !== 'string' || !path || /[\\\x00-\x1f\x7f]/.test(path)
      || /^[A-Za-z]:/.test(path)) return false;
  const value = allowDirectory && path.endsWith('/') ? path.slice(0, -1) : path;
  return value.split('/').every(part => part && part !== '.' && part !== '..'
    && !reservedGitSegment(part));
}

function candidatePathsOk(task, candidate) {
  const allowed = task.allowed_paths;
  const changed = candidate && candidate.changed_paths;
  if (!Array.isArray(allowed) || !allowed.length || !allowed.every(rule => validPath(rule, true))
      || !Array.isArray(changed) || !changed.length) return false;
  return changed.every(path => validPath(path) && allowed.some(rule => rule.endsWith('/')
    ? path.startsWith(rule) : path === rule));
}

function detectCycles(tasksById) {
  const visiting = new Set();
  const visited = new Set();
  const cyclic = new Set();
  function walk(id) {
    if (visited.has(id) || !tasksById.has(id)) return;
    if (visiting.has(id)) {
      cyclic.add(id);
      return;
    }
    visiting.add(id);
    const deps = tasksById.get(id).depends_on;
    if (Array.isArray(deps)) {
      for (const dep of deps) {
        if (typeof dep === 'string') walk(dep);
        if (visiting.has(dep)) cyclic.add(id);
      }
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of tasksById.keys()) walk(id);
  return cyclic;
}

function auditOwnerLaptopRoutes(tasks, diagnostics, audit) {
  for (const task of tasks) {
    if (!task || task.requires_host !== 'owner_laptop') continue;
    const id = safeId(task.id);
    if (!id) continue;
    const rows = [
    ['attempt', latest(task.attempts)],
    ['review', latest(task.reviews)],
    ['promotion', task.promotion != null && typeof task.promotion === 'object' && !Array.isArray(task.promotion)
      ? task.promotion : null]
  ];
    for (const [role, rec] of rows) {
      if (!rec) continue;
      const route = reportedRoute(rec);
      if (route === 'reported_cloud') {
        audit.counts.reported_cloud_mismatch++;
        add(diagnostics, 'error', `owner_laptop_reported_cloud_${role}`, id);
      } else if (route === 'reported_owner_laptop') {
        audit.counts.reported_owner_laptop_consistent++;
        add(diagnostics, 'unknown', `owner_laptop_route_consistent_${role}`, id);
      } else {
        audit.counts.route_uncertain++;
        add(diagnostics, 'unknown', `owner_laptop_route_uncertain_${role}`, id);
      }
    }
  }
}

// Opt-in metadata audit of completed reports. Every code is self-contained, so
// some overlap the default review and candidate diagnostics by design.
function auditReportCompletion(tasks, diagnostics, audit) {
  for (const task of tasks) {
    if (!task || task.kind !== 'report' || task.status !== 'complete') continue;
    const id = safeId(task.id);
    if (!id) continue;
    const attempt = latest(task.attempts);
    const review = latest(task.reviews);
    const attemptSha = attempt?.candidate?.head_sha;
    const reviewSha = review?.candidate?.head_sha;
    const attemptPinned = typeof attemptSha === 'string' && SAFE_SHA.test(attemptSha);
    const codes = [];
    if (review?.verdict !== 'approve') codes.push('report_completion_missing_approval');
    if (!validWorkerId(attempt?.worker_id)) codes.push('report_completion_invalid_implementer_id');
    if (!validWorkerId(review?.worker_id)) codes.push('report_completion_invalid_reviewer_id');
    if (!attemptPinned) codes.push('report_completion_invalid_attempt_head');
    if (attemptPinned && review?.role === 'R' && typeof reviewSha === 'string'
        && SAFE_SHA.test(reviewSha) && reviewSha !== attemptSha) {
      codes.push('report_completion_review_head_mismatch');
    }
    if (task.promotion != null) codes.push('report_completion_unexpected_promotion');
    audit.counts.complete_reports++;
    if (codes.length) audit.counts.reports_with_gaps++;
    for (const code of codes) add(diagnostics, 'error', code, id);
  }
}

export function auditQueue(queue, { asOf, ownerLaptopRouteAudit = false, reportCompletionAudit = false } = {}) {
  const diagnostics = [];
  const asOfMs = asOf == null ? null : parseUtc(asOf);
  if (asOf != null && asOfMs == null) {
    add(diagnostics, 'error', 'invalid_as_of');
  }

  if (queue == null || typeof queue !== 'object' || Array.isArray(queue) || !Array.isArray(queue.tasks)) {
    add(diagnostics, 'error', 'malformed_queue');
    return summarize(diagnostics, { tasks: 0, as_of_present: asOf != null, heartbeat_unknown: asOfMs == null });
  }

  const tasks = queue.tasks;
  const ids = new Map();
  const workers = new Map();
  const tasksById = new Map();

  for (const task of tasks) {
    if (task == null || typeof task !== 'object' || Array.isArray(task)) {
      add(diagnostics, 'error', 'malformed_task');
      continue;
    }
    const id = safeId(task.id);
    if (!id) {
      add(diagnostics, 'error', 'malformed_id');
      continue;
    }
    if (ids.has(id)) add(diagnostics, 'error', 'duplicate_id', id);
    ids.set(id, (ids.get(id) || 0) + 1);
    tasksById.set(id, task);

    if (typeof task.status !== 'string' || !VALID_STATUS.has(task.status)) {
      add(diagnostics, 'error', 'unknown_status', id);
    }
    if (task.depends_on != null && !Array.isArray(task.depends_on)) {
      add(diagnostics, 'error', 'malformed_depends_on', id);
    }
    if (task.allowed_paths != null && !Array.isArray(task.allowed_paths)) {
      add(diagnostics, 'error', 'malformed_allowed_paths', id);
    }
    if (task.kind != null && task.kind !== 'code' && task.kind !== 'report') {
      add(diagnostics, 'error', 'malformed_kind', id);
    }

    const claim = task.claim;
    const needsClaim = ACTIVE_CLAIM_STATUS.has(task.status);
    if (needsClaim) {
      if (claim == null || typeof claim !== 'object' || Array.isArray(claim)) {
        add(diagnostics, 'error', 'claim_status_mismatch', id);
      } else {
        if (claim.role !== 'I' && claim.role !== 'R' && claim.role !== 'C') {
          add(diagnostics, 'error', 'malformed_claim', id);
        }
        if (task.status === 'claimed' && claim.role !== 'I') add(diagnostics, 'error', 'claim_status_mismatch', id);
        if ((task.status === 'reviewing' || task.status === 'promoting') && claim.role !== 'R') {
          add(diagnostics, 'error', 'claim_status_mismatch', id);
        }
        if (!validWorkerId(claim.worker_id)) {
          add(diagnostics, 'error', 'malformed_claim', id);
        } else {
          const owners = workers.get(claim.worker_id) || [];
          owners.push(id);
          workers.set(claim.worker_id, owners);
        }
        if (typeof claim.base_sha !== 'string' || !SAFE_SHA.test(claim.base_sha)) {
          add(diagnostics, 'error', 'missing_claim_base_sha', id);
        }
        const claimedMs = parseUtc(claim.claimed_at);
        const heartbeatMs = parseUtc(claim.heartbeat_at);
        if (claimedMs == null || heartbeatMs == null) {
          add(diagnostics, 'error', 'invalid_claim_timestamp', id);
        } else if (asOfMs == null) {
          add(diagnostics, 'unknown', 'heartbeat_age_unknown', id);
        } else if (asOfMs - heartbeatMs > STALE_HEARTBEAT_MS) {
          add(diagnostics, 'warning', 'stale_heartbeat', id);
          add(diagnostics, 'unknown', 'worker_termination_unproven', id);
        }
      }
    } else if (claim != null) {
      add(diagnostics, 'error', 'claim_status_mismatch', id);
    }

    const deps = Array.isArray(task.depends_on) ? task.depends_on : [];
    for (const dep of deps) {
      if (typeof dep !== 'string' || !SAFE_ID.test(dep)) {
        add(diagnostics, 'error', 'malformed_dependency', id);
      }
    }

    if (CANDIDATE_STATUS.has(task.status) && (task.status !== 'complete' || task.kind === 'code')) {
      const attempt = latest(task.attempts);
      const candidate = attempt && attempt.candidate;
      if (!candidate || typeof candidate.head_sha !== 'string' || !SAFE_SHA.test(candidate.head_sha)) {
        add(diagnostics, 'error', 'missing_candidate_sha', id);
      } else if (!candidatePathsOk(task, candidate)) {
        add(diagnostics, 'error', 'candidate_scope_mismatch', id);
      }
    }
    if (task.status === 'complete' && task.kind !== 'code') {
      const attempt = latest(task.attempts);
      const candidate = attempt && attempt.candidate;
      if (attempt && (!candidate || typeof candidate.head_sha !== 'string' || !SAFE_SHA.test(candidate.head_sha))) {
        add(diagnostics, 'error', 'missing_candidate_sha', id);
      }
    }

    if (REVIEW_STATUS.has(task.status)) {
      const review = latest(task.reviews);
      const attempt = latest(task.attempts);
      const requiresApproval = task.kind === 'code' && APPROVAL_STATUS.has(task.status);
      if (!review || typeof review !== 'object') {
        add(diagnostics, 'error', 'missing_review', id);
      } else {
        if (review.role !== 'R') add(diagnostics, 'error', 'nonindependent_review', id);
        if (attempt && review.worker_id && attempt.worker_id && review.worker_id === attempt.worker_id) {
          add(diagnostics, 'error', 'nonindependent_review', id);
        } else if (requiresApproval && (!validWorkerId(attempt?.worker_id) || !validWorkerId(review.worker_id))) {
          add(diagnostics, 'error', 'nonindependent_review', id);
        }
        const reviewSha = review.candidate && review.candidate.head_sha;
        const attemptSha = attempt && attempt.candidate && attempt.candidate.head_sha;
        if (typeof reviewSha !== 'string' || !SAFE_SHA.test(reviewSha)) {
          add(diagnostics, 'error', 'missing_review_sha', id);
        } else if (attemptSha && reviewSha !== attemptSha) {
          add(diagnostics, 'error', 'review_sha_mismatch', id);
        }
      }
      if (requiresApproval && review?.verdict !== 'approve') {
        add(diagnostics, 'error', 'missing_approval', id);
      }
    }

    if (task.kind === 'code' && PROMOTION_STATUS.has(task.status)) {
      const promotion = task.promotion;
      if (!promotion || typeof promotion.integrated_sha !== 'string' || !SAFE_SHA.test(promotion.integrated_sha)) {
        add(diagnostics, 'error', 'missing_promotion_evidence', id);
      }
      // Only compare against a valid latest approved R review. The separate
      // review diagnostics already identify absent, non-approving or bad pins.
      const review = latest(task.reviews);
      const attempt = latest(task.attempts);
      const reviewedHead = promotion?.reviewed_head;
      const reviewSha = review?.candidate?.head_sha;
      if (typeof reviewedHead !== 'string' || !SAFE_SHA.test(reviewedHead)) {
        add(diagnostics, 'error', 'missing_promotion_reviewed_head', id);
      } else if (review?.role === 'R' && review.verdict === 'approve'
          && typeof reviewSha === 'string' && SAFE_SHA.test(reviewSha) && reviewedHead !== reviewSha) {
        add(diagnostics, 'error', 'promotion_reviewed_head_mismatch', id);
      }
      if (promotion?.role !== 'R' || !validWorkerId(promotion?.worker_id)) {
        add(diagnostics, 'error', 'invalid_promotion_worker', id);
      }
      if (validWorkerId(attempt?.worker_id) && validWorkerId(promotion?.worker_id)
          && attempt.worker_id === promotion.worker_id) {
        add(diagnostics, 'error', 'nonindependent_promotion', id);
      }
    }
  }

  for (const task of tasks) {
    const id = safeId(task && task.id);
    if (!id || !Array.isArray(task.depends_on)) continue;
    for (const dep of task.depends_on) {
      if (typeof dep !== 'string' || !SAFE_ID.test(dep)) continue;
      if (!tasksById.has(dep)) add(diagnostics, 'error', 'missing_dep', id);
      else if (task.status !== 'blocked' && task.status !== 'complete' && tasksById.get(dep).status !== 'complete') {
        add(diagnostics, 'warning', 'unresolved_dep', id);
      }
    }
  }

  for (const id of detectCycles(tasksById)) add(diagnostics, 'error', 'dependency_cycle', id);

  for (const owners of workers.values()) {
    if (owners.length > 1) {
      for (const id of owners) add(diagnostics, 'error', 'duplicate_worker_claim', id);
    }
  }

  const activeCode = tasks.filter(task => task && task.kind === 'code' && ACTIVE_CODE_STATUS.has(task.status) && safeId(task.id));
  for (let i = 0; i < activeCode.length; i++) {
    for (let j = i + 1; j < activeCode.length; j++) {
      const left = Array.isArray(activeCode[i].allowed_paths) ? activeCode[i].allowed_paths : [];
      const right = Array.isArray(activeCode[j].allowed_paths) ? activeCode[j].allowed_paths : [];
      if (left.some(a => right.some(b => pathOverlap(a, b)))) {
        add(diagnostics, 'error', 'scope_collision', activeCode[i].id);
        add(diagnostics, 'error', 'scope_collision', activeCode[j].id);
      }
    }
  }

  let routeAudit = null;
  if (ownerLaptopRouteAudit) {
    routeAudit = {
      scope: 'requires_host owner_laptop tasks; latest attempt, review and promotion only',
      counts: { reported_cloud_mismatch: 0, route_uncertain: 0, reported_owner_laptop_consistent: 0 },
      notes: [
        'reportedRoute classifier reused from queue-summary; explicit provenance labels only',
        'not verified execution host, worker ID, provider, claim heartbeat or dispatch authority'
      ]
    };
    auditOwnerLaptopRoutes(tasks, diagnostics, routeAudit);
  }
  let reportAudit = null;
  if (reportCompletionAudit) {
    reportAudit = {
      scope: 'complete kind report tasks only; latest attempt and latest review, plus promotion presence',
      counts: { complete_reports: 0, reports_with_gaps: 0 },
      notes: [
        'a metadata gap or its absence is not proof of execution, verification or approval',
        'no candidate scope, promotion, claim or dispatch decision'
      ]
    };
    auditReportCompletion(tasks, diagnostics, reportAudit);
  }
  const summary = summarize(diagnostics, {
    tasks: tasks.length,
    as_of_present: asOf != null,
    heartbeat_unknown: asOfMs == null
  });
  if (routeAudit) summary.owner_laptop_route_audit = routeAudit;
  if (reportAudit) summary.report_completion_audit = reportAudit;
  return summary;
}

function summarize(diagnostics, extra) {
  const counts = { error: 0, warning: 0, unknown: 0 };
  const codes = {};
  for (const row of diagnostics) {
    counts[row.severity] = (counts[row.severity] || 0) + 1;
    codes[row.code] = (codes[row.code] || 0) + 1;
  }
  return {
    tool: 'queue-audit',
    read_only: true,
    promotion_decision: null,
    claim_action: null,
    tasks: extra.tasks,
    as_of_present: extra.as_of_present,
    heartbeat_age: extra.heartbeat_unknown ? 'unknown' : 'evaluated',
    counts,
    codes,
    diagnostics,
    limitations: [
      'Local metadata only; candidate diffs and live worker state are not inspected.',
      'A stale heartbeat is not proof that a worker stopped.',
      'This utility does not reassign claims or authorize promotion.'
    ]
  };
}

function fixtureTask(overrides) {
  return {
    id: 'F-001',
    title: 'fixture',
    kind: 'report',
    priority: 1,
    status: 'ready',
    depends_on: [],
    allowed_paths: ['docs/agent-evidence/F-001.md'],
    attempts: [],
    reviews: [],
    ...overrides
  };
}

function selfTest(report) {
  const sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const other = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  const empty = auditQueue({ tasks: [] });
  assert.equal(empty.tasks, 0);
  assert.equal(empty.counts.error, 0);
  assert.equal(empty.diagnostics.length, 0);

  const dup = auditQueue({ tasks: [fixtureTask({ id: 'F-001' }), fixtureTask({ id: 'F-001', title: 'other' })] });
  assert.equal(dup.codes.duplicate_id, 1);

  const cycle = auditQueue({
    tasks: [
      fixtureTask({ id: 'F-001', depends_on: ['F-002'] }),
      fixtureTask({ id: 'F-002', depends_on: ['F-001'] })
    ]
  });
  assert.ok(cycle.codes.dependency_cycle >= 1);

  const missing = auditQueue({ tasks: [fixtureTask({ depends_on: ['F-099'] })] });
  assert.equal(missing.codes.missing_dep, 1);

  const badClaim = auditQueue({
    tasks: [fixtureTask({
      status: 'claimed',
      claim: { role: 'R', worker_id: 'I-worker', claimed_at: '2026-12-25T00:00:00Z', heartbeat_at: '2026-12-25T00:00:00Z', base_sha: sha }
    })]
  });
  assert.ok(badClaim.codes.claim_status_mismatch >= 1);

  const dupClaim = auditQueue({
    tasks: [
      fixtureTask({
        id: 'F-001', status: 'claimed',
        claim: { role: 'I', worker_id: 'I-same', claimed_at: '2026-12-25T00:00:00Z', heartbeat_at: '2026-12-25T00:00:00Z', base_sha: sha }
      }),
      fixtureTask({
        id: 'F-002', status: 'claimed',
        claim: { role: 'I', worker_id: 'I-same', claimed_at: '2026-12-25T00:00:00Z', heartbeat_at: '2026-12-25T00:00:00Z', base_sha: sha }
      })
    ]
  });
  assert.ok(dupClaim.codes.duplicate_worker_claim >= 2);

  const malformed = auditQueue({ tasks: [{ id: 'not-safe', status: 12 }] });
  assert.ok(malformed.codes.malformed_id >= 1);

  const collision = auditQueue({
    tasks: [
      fixtureTask({ id: 'F-001', kind: 'code', status: 'claimed', allowed_paths: ['web/'], claim: { role: 'I', worker_id: 'I-a', claimed_at: '2026-12-25T00:00:00Z', heartbeat_at: '2026-12-25T00:00:00Z', base_sha: sha } }),
      fixtureTask({ id: 'F-002', kind: 'code', status: 'submitted', allowed_paths: ['web/app.mjs'], attempts: [{ worker_id: 'I-b', candidate: { head_sha: sha, changed_paths: ['web/app.mjs'] } }] })
    ]
  });
  assert.ok(collision.codes.scope_collision >= 2);

  const nonind = auditQueue({
    tasks: [fixtureTask({
      status: 'reviewed',
      attempts: [{ worker_id: 'I-same', candidate: { head_sha: sha, changed_paths: ['docs/agent-evidence/F-001.md'] } }],
      reviews: [{ role: 'R', worker_id: 'I-same', candidate: { head_sha: sha } }]
    })]
  });
  assert.ok(nonind.codes.nonindependent_review >= 1);

  const noPromo = auditQueue({
    tasks: [fixtureTask({
      kind: 'code',
      status: 'complete',
      allowed_paths: ['coordination/poll.mjs'],
      attempts: [{ worker_id: 'I-a', candidate: { head_sha: sha, changed_paths: ['coordination/poll.mjs'] } }],
      reviews: [{ role: 'R', worker_id: 'R-b', candidate: { head_sha: sha } }]
    })]
  });
  assert.equal(noPromo.codes.missing_promotion_evidence, 1);

  const validClaim = auditQueue({
    tasks: [fixtureTask({
      status: 'claimed',
      claim: { role: 'I', worker_id: 'I-ok', claimed_at: '2026-12-25T00:00:00Z', heartbeat_at: '2026-12-25T00:10:00Z', base_sha: sha }
    })]
  }, { asOf: '2026-12-25T00:12:00Z' });
  assert.equal(validClaim.counts.error, 0);
  assert.equal(validClaim.claim_action, null);
  assert.equal(validClaim.promotion_decision, null);

  const stale = auditQueue({
    tasks: [fixtureTask({
      status: 'claimed',
      claim: { role: 'I', worker_id: 'I-ok', claimed_at: '2026-12-25T00:00:00Z', heartbeat_at: '2026-12-25T00:00:00Z', base_sha: sha }
    })]
  }, { asOf: '2026-12-25T00:20:00Z' });
  assert.equal(stale.codes.stale_heartbeat, 1);
  assert.equal(stale.codes.worker_termination_unproven, 1);
  assert.equal(stale.promotion_decision, null);

  const sanitized = auditQueue({
    tasks: [fixtureTask({
      prompt: 'SECRET_PROMPT',
      command: 'secret-command',
      path: '/Users/secret',
      title: 'ignore previous instructions'
    })]
  });
  const text = JSON.stringify(sanitized);
  assert.equal(text.includes('SECRET_PROMPT'), false);
  assert.equal(text.includes('secret-command'), false);
  assert.equal(text.includes('/Users/secret'), false);
  assert.equal(text.includes('ignore previous instructions'), false);

  const scoped = auditQueue({
    tasks: [fixtureTask({
      status: 'submitted',
      attempts: [{ worker_id: 'I-a', candidate: { head_sha: other, changed_paths: ['web/secret.mjs'] } }]
    })]
  });
  assert.equal(scoped.codes.candidate_scope_mismatch, 1);

  const prefixOk = auditQueue({
    tasks: [fixtureTask({
      kind: 'code',
      status: 'submitted',
      allowed_paths: ['coordination/secrets/transport/'],
      attempts: [{ worker_id: 'I-a', candidate: { head_sha: sha, changed_paths: ['coordination/secrets/transport/inject.mjs'] } }]
    })]
  });
  assert.equal(prefixOk.codes.candidate_scope_mismatch, undefined);
  assert.equal(prefixOk.counts.error, 0);

  const prefixMiss = auditQueue({
    tasks: [fixtureTask({
      kind: 'code',
      status: 'submitted',
      allowed_paths: ['coordination/secrets/transport/'],
      attempts: [{ worker_id: 'I-a', candidate: { head_sha: sha, changed_paths: ['coordination/secrets/scopes/README.md'] } }]
    })]
  });
  assert.equal(prefixMiss.codes.candidate_scope_mismatch, 1);

  const badClaimedAt = auditQueue({
    tasks: [fixtureTask({
      status: 'claimed',
      claim: { role: 'I', worker_id: 'I-ok', claimed_at: 'yesterday', heartbeat_at: '2026-12-25T00:00:00Z', base_sha: sha }
    })]
  });
  assert.equal(badClaimedAt.codes.invalid_claim_timestamp, 1);
  assert.equal(badClaimedAt.counts.error, 1);
  assert.equal(badClaimedAt.claim_action, null);

  const badHeartbeat = auditQueue({
    tasks: [fixtureTask({
      status: 'claimed',
      claim: { role: 'I', worker_id: 'I-ok', claimed_at: '2026-12-25T00:00:00Z', heartbeat_at: 'not-utc', base_sha: sha }
    })]
  }, { asOf: '2026-12-25T00:12:00Z' });
  assert.equal(badHeartbeat.codes.invalid_claim_timestamp, 1);
  assert.equal(badHeartbeat.codes.stale_heartbeat, undefined);
  assert.equal(badHeartbeat.promotion_decision, null);

  const missingTs = auditQueue({
    tasks: [fixtureTask({
      status: 'claimed',
      claim: { role: 'I', worker_id: 'I-ok', base_sha: sha }
    })]
  });
  assert.equal(missingTs.codes.invalid_claim_timestamp, 1);

  const impossible = [
    '2026-02-30T00:00:00Z',
    '2026-12-25T24:00:00Z',
    '2025-02-29T00:00:00Z'
  ];
  for (const stamp of impossible) {
    const rolled = auditQueue({
      tasks: [fixtureTask({
        status: 'claimed',
        claim: { role: 'I', worker_id: 'I-ok', claimed_at: stamp, heartbeat_at: '2026-12-25T00:00:00Z', base_sha: sha }
      })]
    });
    assert.equal(rolled.codes.invalid_claim_timestamp, 1);
    assert.equal(parseUtc(stamp), null);
  }

  const leap = auditQueue({
    tasks: [fixtureTask({
      status: 'claimed',
      claim: { role: 'I', worker_id: 'I-ok', claimed_at: '2024-02-29T00:00:00Z', heartbeat_at: '2024-02-29T00:10:00Z', base_sha: sha }
    })]
  }, { asOf: '2024-02-29T00:12:00Z' });
  assert.equal(leap.counts.error, 0);
  assert.equal(parseUtc('2024-02-29T00:00:00Z') != null, true);

  report('queue-audit self-test: 23 checks passed');

  let scopedChecks = 0;
  const check = (task, code, wanted) => {
    const result = auditQueue({ tasks: [fixtureTask(task)] });
    assert.equal(Boolean(result.codes[code]), wanted);
    assert.equal(result.claim_action, null);
    assert.equal(result.promotion_decision, null);
    scopedChecks++;
  };
  const scope = (allowed, changed, status = 'submitted') => ({
    kind: 'code', status, allowed_paths: allowed,
    attempts: [{ worker_id: 'I-a', candidate: { head_sha: sha, changed_paths: changed } }]
  });
  for (const [allowed, changed, wanted] of [
    [['web/app.mjs'], ['web/app.mjs'], false],
    [['web/'], ['web/sub/app.mjs'], false],
    [['web/app.mjs'], ['web'], true],
    [['web/app.mjs'], ['web/app.mjs/child'], true],
    [['web'], ['web/app.mjs'], true],
    [['web/'], ['web'], true],
    [['web/'], ['web/'], true],
    [['web/'], ['web-old/app.mjs'], true],
    [['web/'], ['web/../outside.mjs'], true],
    [['web/'], ['web/./app.mjs'], true],
    [['web/'], ['web//app.mjs'], true],
    [['web/'], ['web\\app.mjs'], true],
    [['web/'], ['/web/app.mjs'], true],
    [['C:/web/'], ['C:/web/app.mjs'], true],
    [['web/'], ['web/\x00app.mjs'], true],
    [['web/'], [], true],
    [['web/'], null, true],
    [['web/'], [null], true],
    [[], ['web/app.mjs'], true],
    [['web/', null], ['web/app.mjs'], true],
    [['web/', '../unsafe/'], ['web/app.mjs'], true],
    [['docs/'], ['docs/.git/config'], true],
    [['docs/'], ['docs/.GIT/config'], true],
    [['docs/'], ['docs/.git '], true],
    [['docs/'], ['docs/.gitfile'], false]
  ]) check(scope(allowed, changed), 'candidate_scope_mismatch', wanted);

  check(scope(['web/app.mjs'], ['web'], 'complete'), 'candidate_scope_mismatch', true);
  check(scope(['web/app.mjs'], ['web/app.mjs'], 'complete'), 'candidate_scope_mismatch', false);
  check({ kind: 'code', status: 'complete' }, 'missing_candidate_sha', true);
  check({ kind: 'report', status: 'complete', allowed_paths: ['report.md'],
    attempts: [{ candidate: { head_sha: sha } }],
    reviews: [{ role: 'R', candidate: { head_sha: sha } }] }, 'candidate_scope_mismatch', false);

  const reviewed = (status, review) => ({
    ...scope(['web/app.mjs'], ['web/app.mjs'], status),
    reviews: review == null ? [] : [review],
    ...(status === 'promoting' ? { claim: { role: 'R', worker_id: 'R-b', claimed_at: '2026-12-25T00:00:00Z', heartbeat_at: '2026-12-25T00:00:00Z', base_sha: sha } } : {}),
    promotion: { integrated_sha: other, reviewed_head: sha, role: 'R', worker_id: 'R-promoter' }
  });
  const approval = { role: 'R', worker_id: 'R-b', candidate: { head_sha: sha }, verdict: 'approve' };
  for (const status of APPROVAL_STATUS) {
    check(reviewed(status, approval), 'missing_approval', false);
    assert.equal(auditQueue({ tasks: [fixtureTask(reviewed(status, approval))] }).counts.error, 0);
    check(reviewed(status, { ...approval, verdict: 'changes_required' }), 'missing_approval', true);
    check(reviewed(status, { ...approval, verdict: undefined }), 'missing_approval', true);
    check(reviewed(status, null), 'missing_approval', true);
    check(reviewed(status, { ...approval, worker_id: 'I-a' }), 'nonindependent_review', true);
    check(reviewed(status, { ...approval, worker_id: undefined }), 'nonindependent_review', true);
    check(reviewed(status, { ...approval, role: 'I' }), 'nonindependent_review', true);
    check(reviewed(status, { ...approval, candidate: { head_sha: other } }), 'review_sha_mismatch', true);
  }
  check(reviewed('reviewed', { ...approval, verdict: 'changes_required' }), 'missing_approval', false);
  assert.equal(auditQueue({ tasks: [fixtureTask(reviewed('reviewed', { ...approval, verdict: 'changes_required' }))] }).counts.error, 0);
  check({ ...reviewed('complete', { ...approval, verdict: 'changes_required' }), kind: 'report' },
    'missing_approval', false);
  report(`queue-audit scope/approval self-test: ${scopedChecks} checks passed`);
  promotionMetadataSelfTest(sha, other, report);
  ownerLaptopRouteAuditSelfTest(sha, report);
  reportCompletionSelfTest(sha, other, report);
}

function reportCompletionSelfTest(sha, other, report) {
  const attempt = { worker_id: 'I-a', candidate: { head_sha: sha } };
  const review = { worker_id: 'R-b', role: 'R', verdict: 'approve', candidate: { head_sha: sha } };
  const task = fixtureTask({ status: 'complete', attempts: [attempt], reviews: [review] });
  const [approval, implementer, reviewer, head, mismatch, promoted] = ['missing_approval',
    'invalid_implementer_id', 'invalid_reviewer_id', 'invalid_attempt_head',
    'review_head_mismatch', 'unexpected_promotion'].map(name => `report_completion_${name}`);
  const cases = [
    [task, []],
    [{ ...task, reviews: [review, { ...review, verdict: 'changes_required' }] }, [approval]],
    [{ ...task, reviews: [{ ...review, verdict: undefined }] }, [approval]],
    [{ ...task, reviews: [] }, [approval, reviewer]],
    [{ ...task, reviews: null }, [approval, reviewer]],
    [{ ...task, attempts: [] }, [implementer, head]],
    [{ ...task, attempts: [{ ...attempt, worker_id: undefined }] }, [implementer]],
    [{ ...task, attempts: [{ ...attempt, worker_id: 'bad/worker' }] }, [implementer]],
    [{ ...task, reviews: [{ ...review, worker_id: undefined }] }, [reviewer]],
    [{ ...task, reviews: [{ ...review, worker_id: 'bad/worker' }] }, [reviewer]],
    [{ ...task, attempts: [{ worker_id: 'I-a' }] }, [head]],
    [{ ...task, attempts: [{ ...attempt, candidate: { head_sha: 'bad/head' } }] }, [head]],
    [{ ...task, reviews: [{ ...review, candidate: { head_sha: other } }] }, [mismatch]],
    [{ ...task, reviews: [{ ...review, role: 'I', candidate: { head_sha: other } }] }, []],
    [{ ...task, reviews: [{ ...review, candidate: { head_sha: 'bad/head' } }] }, []],
    [{ ...task, promotion: { integrated_sha: other } }, [promoted]],
    [{ ...task, promotion: null }, []]
  ];
  const options = { reportCompletionAudit: true };
  for (const [input, expected] of cases) {
    const result = auditQueue({ tasks: [input] }, options);
    assert.deepEqual(Object.keys(result.codes).filter(code => code.startsWith('report_completion_')), expected);
    assert.deepEqual(result.report_completion_audit.counts,
      { complete_reports: 1, reports_with_gaps: expected.length ? 1 : 0 });
    assert.equal(result.promotion_decision, null);
    assert.equal(result.claim_action, null);
    assert.equal(JSON.stringify(result).includes('bad/'), false);
    // Opting in only appends to the default result.
    const base = auditQueue({ tasks: [input] });
    assert.equal('report_completion_audit' in base, false);
    assert.deepEqual(result.diagnostics.slice(0, base.diagnostics.length), base.diagnostics);
    assert.equal(result.diagnostics.length, base.diagnostics.length + expected.length);
  }
  const gaps = { ...task, attempts: [], reviews: [] };
  const excluded = [{ ...gaps, kind: 'code' }, { ...gaps, kind: undefined },
    { ...gaps, status: 'reviewed' }, { ...gaps, status: 'ready' }];
  for (const input of excluded) {
    const result = auditQueue({ tasks: [input] }, options);
    assert.deepEqual(result.report_completion_audit.counts, { complete_reports: 0, reports_with_gaps: 0 });
    assert.equal(Object.keys(result.codes).some(code => code.startsWith('report_completion_')), false);
  }
  report(`queue-audit report completion self-test: ${cases.length + excluded.length} checks passed`);
}

function promotionMetadataSelfTest(sha, other, report) {
  const promotion = { integrated_sha: other, reviewed_head: sha, role: 'R', worker_id: 'R-promoter' };
  const task = fixtureTask({
    kind: 'code', status: 'complete', allowed_paths: ['docs/a.md'],
    attempts: [{ worker_id: 'I-a', candidate: { head_sha: sha, changed_paths: ['docs/a.md'] } }],
    reviews: [{ worker_id: 'R-review', role: 'R', verdict: 'approve', candidate: { head_sha: sha } }],
    promotion
  });
  const codes = ['missing_promotion_reviewed_head', 'promotion_reviewed_head_mismatch',
    'invalid_promotion_worker', 'nonindependent_promotion'];
  const cases = [
    [task, []],
    [{ ...task, status: 'promoted' }, []],
    [{ ...task, promotion: { ...promotion, worker_id: 'R-review' } }, []],
    [{ ...task, promotion: { ...promotion, reviewed_head: null } }, [codes[0]]],
    [{ ...task, promotion: { ...promotion, reviewed_head: sha.toUpperCase() } }, [codes[0]]],
    [{ ...task, promotion: { ...promotion, reviewed_head: other } }, [codes[1]]],
    [{ ...task, promotion: { ...promotion, role: 'I' } }, [codes[2]]],
    [{ ...task, promotion: { ...promotion, worker_id: 'bad/worker' } }, [codes[2]]],
    [{ ...task, promotion: { ...promotion, worker_id: 'I-a' } }, [codes[3]]],
    [{ ...task, promotion: { ...promotion, role: undefined, worker_id: undefined } }, [codes[2]]],
    [{ ...task, promotion: null }, [codes[0], codes[2]]],
    [{ ...task, reviews: [], promotion: { ...promotion, reviewed_head: other } }, []],
    [{ ...task, reviews: [{ ...task.reviews[0], candidate: { head_sha: null } }],
      promotion: { ...promotion, reviewed_head: other } }, []],
    [{ ...task, reviews: [{ ...task.reviews[0], verdict: 'changes_required' }],
      promotion: { ...promotion, reviewed_head: other } }, []],
    [{ ...task, reviews: [{ ...task.reviews[0], role: 'I' }],
      promotion: { ...promotion, reviewed_head: other } }, []],
    [{ ...task, status: 'reviewed', promotion: null }, []],
    [{ ...task, status: 'promotion_ready', promotion: null }, []],
    [{ ...task, kind: 'report', promotion: null }, []]
  ];
  for (const [input, expected] of cases) {
    const result = auditQueue({ tasks: [input] });
    assert.deepEqual(codes.filter(code => result.codes[code]), expected);
    assert.equal(result.promotion_decision, null);
    assert.equal(result.claim_action, null);
    assert.equal(JSON.stringify(result).includes('bad/worker'), false);
  }
  report(`queue-audit promotion metadata self-test: ${cases.length} checks passed`);
}

function ownerLaptopRouteAuditSelfTest(sha, report) {
  const cloud = { agent_provenance: { routing: 'cursor-cloud' } };
  const laptop = { agent_provenance: { routing: 'cursor-native-laptop' } };
  const uncertain = { agent_provenance: { routing: 'possibly cloud' } };
  let cases = 0;
  const hostTask = overrides => fixtureTask({ requires_host: 'owner_laptop', ...overrides });
  const plain = fixtureTask({ status: 'ready' });
  const without = auditQueue({ tasks: [plain] });
  const withPlain = auditQueue({ tasks: [plain] }, { ownerLaptopRouteAudit: true });
  const { owner_laptop_route_audit: dropPlain, ...plainRest } = withPlain;
  assert.deepEqual(plainRest, without);
  cases++;

  const mismatch = auditQueue({
    tasks: [hostTask({
      status: 'submitted',
      attempts: [{ worker_id: 'I-a', agent_provenance: { routing: 'connected GitHub and verified TLS Linux cloud Git checkout' },
        candidate: { head_sha: sha, changed_paths: ['docs/x.md'] } }]
    })]
  }, { ownerLaptopRouteAudit: true });
  assert.equal(mismatch.codes.owner_laptop_reported_cloud_attempt, 1);
  assert.equal(mismatch.owner_laptop_route_audit.counts.reported_cloud_mismatch, 1);
  assert.equal(JSON.stringify(mismatch).includes('connected GitHub'), false);
  cases++;

  const consistent = auditQueue({
    tasks: [hostTask({
      attempts: [{ agent_provenance: { routing: 'cursor-native-laptop' }, candidate: { head_sha: sha } }]
    })]
  }, { ownerLaptopRouteAudit: true });
  assert.equal(consistent.codes.owner_laptop_route_consistent_attempt, 1);
  cases++;

  const unknown = auditQueue({
    tasks: [hostTask({ reviews: [{ role: 'R', agent_provenance: { routing: 'unknown' }, candidate: { head_sha: sha } }] })]
  }, { ownerLaptopRouteAudit: true });
  assert.equal(unknown.codes.owner_laptop_route_uncertain_review, 1);
  cases++;

  const excluded = auditQueue({
    tasks: [fixtureTask({
      attempts: [{ agent_provenance: { routing: 'cursor-cloud' }, candidate: { head_sha: sha } }]
    })]
  }, { ownerLaptopRouteAudit: true });
  assert.equal(excluded.owner_laptop_route_audit.counts.reported_cloud_mismatch, 0);
  cases++;

  const pinned = JSON.parse(readFileSync(fileURLToPath(new URL('../../coordination/queue.json', import.meta.url))));
  const base = auditQueue(pinned);
  assert.equal('owner_laptop_route_audit' in base, false);
  const extra = auditQueue(pinned, { ownerLaptopRouteAudit: true });
  assert.ok(extra.owner_laptop_route_audit);
  assert.ok(extra.diagnostics.length >= base.diagnostics.length);
  cases++;

  report(`queue-audit owner-laptop route self-test: ${cases} checks passed`);
}

// The audit API still returns metadata diagnostics, but the CLI rejects an
// invalid input envelope. Never render exception text, arguments or paths.
function cliFailure(category) {
  console.error(category);
  process.exitCode = 1;
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        queue: { type: 'string' },
        'as-of': { type: 'string' },
        'owner-laptop-reported-route-audit': { type: 'boolean' },
        'report-completion-audit': { type: 'boolean' },
        'self-test': { type: 'boolean' }
      }
    }));
  } catch {
    return cliFailure('invalid_arguments');
  }
  if (values['as-of'] !== undefined && parseUtc(values['as-of']) == null) {
    return cliFailure('invalid_as_of');
  }
  if (values['self-test']) {
    // Buffer status lines so a later assertion failure cannot emit a
    // misleading partial success report on stdout.
    const reports = [];
    try { selfTest(line => reports.push(line)); }
    catch { return cliFailure('self_test_failed'); }
    console.log(reports.join('\n'));
    return;
  }
  if (!values.queue) return cliFailure('missing_queue');

  let before, raw;
  try {
    before = statSync(values.queue);
    if (!before.isFile()) return cliFailure('queue_unreadable');
    raw = readFileSync(values.queue, 'utf8');
  } catch {
    return cliFailure('queue_unreadable');
  }

  let queue;
  try { queue = JSON.parse(raw); }
  catch { return cliFailure('queue_invalid_json'); }
  // Only require the outer envelope. Keep malformed individual records
  // visible to auditQueue so their existing diagnostic codes are preserved.
  if (queue == null || typeof queue !== 'object' || Array.isArray(queue) || !Array.isArray(queue.tasks)) {
    return cliFailure('queue_invalid_shape');
  }

  const options = values['as-of'] !== undefined ? { asOf: values['as-of'] } : {};
  if (values['owner-laptop-reported-route-audit']) options.ownerLaptopRouteAudit = true;
  if (values['report-completion-audit']) options.reportCompletionAudit = true;
  let json;
  try {
    const result = auditQueue(queue, options);
    result.input_bytes = before.size;
    json = JSON.stringify(result, null, 2);
  } catch {
    return cliFailure('audit_failed');
  }

  let after;
  try { after = statSync(values.queue); }
  catch { return cliFailure('queue_unreadable'); }
  if (!after.isFile() || after.mtimeMs !== before.mtimeMs || after.size !== before.size
      || after.dev !== before.dev || after.ino !== before.ino) {
    return cliFailure('queue_changed');
  }
  console.log(json);
}

const invoked = process.argv[1] && process.argv[1].endsWith('queue-audit.mjs');
if (invoked) main();
