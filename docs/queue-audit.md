# Queue contract audit

On a queue with archived tasks, run `node docs/tools/queue-archive.mjs hydrate /path/outside/queue-full.json` first and pass that file as `--queue`; the raw file gives false errors and understated totals.

Frozen synthetic acceptance for F-064 on claim base `60d5f60ead95a9cfba94cbb88e50c52ecf1bcaf6`.
This is a documentation/support utility, not the Factory runtime CLI. It does not act on claims, reassign work, or produce a promotion decision.

The promoted queue-audit tool remains optional. It is not wired into `poll.mjs`, runtime prompts, or mandatory worker startup. The audit remains read-only.

## Usage

```sh
node docs/tools/queue-audit.mjs --queue coordination/queue.json
node docs/tools/queue-audit.mjs --self-test
node docs/tools/queue-audit.mjs --queue coordination/queue.json --as-of 2026-12-25T00:00:00Z
```

The utility reads a local queue JSON file and prints a bounded sanitized summary. It makes no model calls, network calls, GitHub calls, or file mutations. Optional `--as-of` must be an explicit UTC timestamp. Without `--as-of`, claim heartbeat age is unknown.

### CLI input rejection

On input or internal failure, the CLI exits nonzero, writes exactly one fixed
category line to stderr and emits no stdout. It does not echo supplied
arguments, file paths, JSON text or exception details. Categories:

- `invalid_arguments`: invalid option syntax or unknown options.
- `missing_queue`: no queue path supplied.
- `invalid_as_of`: supplied timestamp is not strict calendar-valid UTC (including an empty timestamp).
- `queue_unreadable`: missing, unreadable or initially non-regular queue file.
- `queue_invalid_json`: unreadable JSON syntax.
- `queue_invalid_shape`: the parsed input must be a non-array object with a `tasks` array.
- `queue_changed`: file identity, size, modification time or regular-file status changed during the read-only audit.
- `audit_failed`: unexpected audit or serialization failure.
- `self_test_failed`: self-test failure; no partial success output.

The envelope check does not validate the individual tasks: malformed entries
within `tasks` still produce ordinary audit diagnostics in the JSON result.
A valid envelope with metadata findings is not a CLI input failure; successful
output includes `input_bytes`, with decision/action fields still null. The
imported `auditQueue` API retains its existing diagnostic behavior.

The existing `docs/tools/queue-summary.mjs` tool is unchanged.

## Audit rules

Validate only locally inspectable metadata:

- unique task IDs
- dependency existence and acyclicity
- known states
- claim role and worker uniqueness, and claim/status consistency
- unresolved dependencies on incomplete prerequisites
- candidate scope against allowed paths (directional membership; see F-168 below), and pinned SHA presence
- independent review pairing
- promotion evidence presence for completed or promoted code
- active code-scope collisions, including path-prefix cases

Distinguish errors, warnings, unknown evidence, stale heartbeat, and absence of worker-termination proof. A stale heartbeat is a signal to investigate. It is not permission to steal a claim. The audit never proves that a worker has stopped.

Known states are `blocked`, `ready`, `claimed`, `submitted`, `review_ready`, `reviewing`, `reviewed`, `promotion_ready`, `promoting`, `promoted`, `complete`, and `awaiting_approval`.

Active code statuses for scope collisions are `claimed`, `submitted`, `review_ready`, `reviewing`, `reviewed`, `promotion_ready`, and `promoting`.

An active claim with a missing or invalid `claimed_at` or `heartbeat_at` is an error `invalid_claim_timestamp`. Invalid timestamps include UTC-shaped values that `Date.parse` rolls over, such as `2026-02-30T00:00:00Z`, `2026-12-25T24:00:00Z`, and `2025-02-29T00:00:00Z`. Leap-day `2024-02-29T00:00:00Z` remains valid. Invalid timestamps are not treated as unknown heartbeat age or as a fresh heartbeat.

When `--as-of` is present, a claim heartbeat older than 15 minutes is reported as `stale_heartbeat`. Worker termination remains unproven. A stale heartbeat is a warning. It does not authorize reassignment.

## F-168 directional candidate scope (promoted)

Candidate `changed_paths` membership is **directional**, not symmetric path overlap:

- **Accept** an exact match to an allowed file path, or any descendant path under an allowed **directory** rule (allowed path ends with `/`).
- **Reject** a changed path that is only an ancestor of a narrower allowed file (for example allowed `web/app.mjs` with changed `web/`), empty or missing `changed_paths`, malformed relative paths, Windows drive prefixes, `..` or `.` segments, or reserved Git administrative segments (including case variants and `.git` followed by whitespace). Ordinary names such as `.gitfile` remain valid.
- **Report-only** tasks in `complete` do not re-check candidate scope. **Code** tasks in `complete` still require a pinned candidate SHA and directional scope on the latest attempt.
- **Active code-scope collision** detection (overlapping in-flight allowed paths) is unchanged and still uses symmetric prefix overlap.

Violations emit `candidate_scope_mismatch`. This is metadata only; it does not authorize reassignment, promotion, or a scope waiver.

## F-168 independent approval metadata (promoted)

For **ordinary code** in `promotion_ready`, `promoting`, `promoted`, or `complete`, the latest review must carry `verdict: approve` or the audit reports `missing_approval`.

Distinctions:

- `reviewed` with `verdict: changes_required` does **not** emit `missing_approval` (reversible review state).
- Report-only completion does **not** use `missing_approval`.
- Missing review, non-`R` reviewer, implementer/reviewer identity overlap, missing review SHA, or SHA mismatch still use the existing review diagnostics (`missing_review`, `nonindependent_review`, `missing_review_sha`, `review_sha_mismatch`).

`promotion_decision` and `claim_action` in the JSON output remain **null**. Diagnostics are not authorization to promote, terminate workers, or infer approvals that are not in the queue record.

## F-183 reported owner-host route audit (promoted)

Opt in to checking recorded routing metadata against owner-laptop task scope:

```sh
node docs/tools/queue-audit.mjs --queue coordination/queue.json --owner-laptop-reported-route-audit
```

The flag adds `owner_laptop_route_audit` and route diagnostics; without it, the default diagnostics and output are unchanged. Only tasks with `requires_host: owner_laptop` and safe task IDs are included. For each, the audit checks the last recorded attempt, last recorded review (array order, not timestamp order), and recorded promotion object, when present. It does not inspect older attempts/reviews, claims, or coordinator history; absent records are not counted. These are **record counts**, not task counts, run counts, or host attestation. This scope is not filtered by `--as-of`, which controls claim heartbeat age.

The shared queue-summary `reportedRoute` classifier recognizes explicit provenance routing labels and recognized complete spellings; missing, conflicting, ambiguous or unrecognized labels are uncertain. A native subscription alone does not identify the host. For each record, substitute `attempt`, `review`, or `promotion` for `<record>` in the fixed diagnostic codes:

| Count under `owner_laptop_route_audit.counts` | Diagnostic code | Severity and meaning |
| --- | --- | --- |
| `reported_cloud_mismatch` | `owner_laptop_reported_cloud_<record>` | Error: reported cloud route conflicts with owner-laptop scope. |
| `route_uncertain` | `owner_laptop_route_uncertain_<record>` | Unknown: no consistent recognized route label. |
| `reported_owner_laptop_consistent` | `owner_laptop_route_consistent_<record>` | Unknown: reported owner-laptop route is consistent with scope, but is not proven. |

Route diagnostics emit safe task IDs, fixed codes and severities, not raw provenance. They do not prove an actual execution host, provider, worker identity, heartbeat or worker termination, and do not establish actual quota, billing, dispatch eligibility or promotion authority. A reported mismatch is a reason to investigate; a zero mismatch count does not establish compliance. `promotion_decision` and `claim_action` remain null; use the normal queue contract and independent evidence for decisions.

## F-188 promotion pin and independent promoter metadata (promoted)

For **ordinary code** tasks in `promoted` or `complete` status, the audit always compares latest `promotion` metadata against the latest attempt and review rows. Report-only tasks and code still in `reviewed` / `promotion_ready` are out of scope except where existing review diagnostics already apply. This is **queue metadata only**; it does not prove integration ran, checks passed, or that the promoter acted on the actual host.

| Diagnostic code | When it fires |
| --- | --- |
| `missing_promotion_evidence` | Missing or non-40-hex `promotion.integrated_sha` (unchanged from earlier audits). |
| `missing_promotion_reviewed_head` | `promotion.reviewed_head` missing or not a 40-character lowercase hex SHA. |
| `promotion_reviewed_head_mismatch` | `promotion.reviewed_head` differs from the **latest** `R` review with `verdict: approve` and a valid review candidate `head_sha`. |
| `invalid_promotion_worker` | `promotion.role` is not `R`, or `promotion.worker_id` is missing or not a safe worker id pattern. |
| `nonindependent_promotion` | `promotion.worker_id` equals the latest attempt `worker_id`. |

**Positive path:** `complete` / `promoted` code with valid `integrated_sha`, `reviewed_head` matching the latest approved R review head, `promotion.role: R`, distinct promoter and implementer worker ids → no promotion-pin errors (review and scope diagnostics may still apply).

**Suppressed mismatch:** if the latest review is missing, not `R`, not `approve`, or lacks a valid review `head_sha`, `promotion_reviewed_head_mismatch` is **not** emitted; the existing review diagnostics (`missing_review`, `missing_approval`, `review_sha_mismatch`, etc.) carry that uncertainty instead.

Independent R promoter metadata in the promotion row is a **recorded claim**, not evidence of actual execution, git push success, or authority to promote. `promotion_decision` and `claim_action` stay **null**. Owner-laptop route diagnostics (`--owner-laptop-reported-route-audit`) are unchanged and optional.

## F-194 completed report review evidence audit

Opt in to checking the review metadata recorded on completed reports:

```sh
node docs/tools/queue-audit.mjs --queue coordination/queue.json --report-completion-audit
```

The programmatic option is `auditQueue(queue, { reportCompletionAudit: true })`. It combines with `--as-of` and `--owner-laptop-reported-route-audit`. Without it, diagnostics and output are unchanged.

Scope is tasks with `kind: report`, `status: complete` and a safe task ID. Code tasks, other or absent kinds and other statuses are excluded. Only the last recorded attempt and last recorded review (array order) are read, so an older approval does not cover a later non-approving review. All codes have severity `error`.

| Diagnostic code | When it fires | Possible overlap with default codes |
| --- | --- | --- |
| `report_completion_missing_approval` | No latest review, or its `verdict` is not exactly `approve`. The reviewer role is not checked here. | `missing_review` |
| `report_completion_invalid_implementer_id` | Latest attempt `worker_id` is absent or not a safe worker ID. | none |
| `report_completion_invalid_reviewer_id` | Latest review `worker_id` is absent or not a safe worker ID. | `missing_review` |
| `report_completion_invalid_attempt_head` | No latest attempt, or its `candidate.head_sha` is not a 40-character lowercase hex SHA. | `missing_candidate_sha` |
| `report_completion_review_head_mismatch` | Latest review has role `R`, both head SHAs are valid and they differ. | `review_sha_mismatch` |
| `report_completion_unexpected_promotion` | `promotion` is present with any non-null value; a completed report should have none. | none |

Overlap is deliberate: default diagnostics are kept as they are, and each opt-in code stands alone, so one record gap can appear under both names and in `counts.error` twice. A missing or malformed review head SHA stays under the default `missing_review_sha`, and a non-`R` reviewer or shared implementer/reviewer ID stays under `nonindependent_review`.

The flag adds `report_completion_audit.counts`: `complete_reports` examined and `reports_with_gaps` (at least one code in this table; default codes are not counted there). Output carries safe task IDs and fixed codes only. A gap is missing or inconsistent metadata, not proof that review did not happen, and a zero count is not proof that it did. No candidate scope check, promotion rule, claim action or approval is added; `promotion_decision` and `claim_action` remain null.

## Output

Print only safe task identifiers matching `F-` plus digits, counts, and fixed diagnostic codes. Do not print raw traces, commands, prompts, secret fields, private paths, or arbitrary untrusted strings. Invalid identifiers are counted and omitted.

The live queue larger than 1 MB may be used as a read-only test input. Report the summary and limitations, not the full queue content.

## Frozen synthetic checks

1. Duplicate task IDs are errors.
2. Dependency cycles are errors.
3. A missing dependency is an error.
4. Inconsistent or duplicate claims are errors.
5. Malformed fields are errors.
6. Active code-scope collisions, including path-prefix overlap, are errors.
7. A nonindependent review is an error.
8. Missing promotion evidence on completed or promoted code is an error.
9. A valid claim is accepted without authorizing reassignment.
10. A stale claim heartbeat is a warning and leaves worker termination unproven.
11. An empty queue emits zero counts and no diagnostics.
12. Output omits raw prompts, commands, private paths, and arbitrary untrusted strings.
13. The input queue file is not mutated.
14. Existing `node --test` still passes; Factory tests are unmodified.

## Attempt 2 correction checks

15. A submitted candidate whose changed path is inside an allowed directory prefix, such as `coordination/secrets/transport/`, is accepted.
16. A changed path outside that directory prefix is still `candidate_scope_mismatch`. Active code-scope collisions, including path-prefix overlap, still fail.

## F-089 timestamp checks

17. An active claim with an invalid `claimed_at` is `invalid_claim_timestamp`.
18. An active claim with an invalid `heartbeat_at` is `invalid_claim_timestamp` and is not reported as a stale heartbeat.
19. Valid timestamps still accept a current claim. The input queue file is not mutated.

## F-098 calendar checks

20. `2026-02-30T00:00:00Z` is `invalid_claim_timestamp`.
21. `2026-12-25T24:00:00Z` is `invalid_claim_timestamp`.
22. `2025-02-29T00:00:00Z` is `invalid_claim_timestamp`.
23. Leap-day `2024-02-29T00:00:00Z` remains a valid claim timestamp. Missing timestamps and the stale-heartbeat warning stay unchanged.

## F-168 directional scope checks

24. Under allowed file `web/app.mjs`, changed `web/app.mjs` is accepted; changed `web/` is `candidate_scope_mismatch`.
25. Under allowed directory `coordination/secrets/transport/`, a descendant changed path is accepted; a path outside that prefix is `candidate_scope_mismatch`.
26. Malformed, empty, or reserved-path changed entries (including `.git` segment variants) are `candidate_scope_mismatch`.
27. Completed report-only tasks do not emit scope mismatches from missing historical candidate paths.

## F-168 approval metadata checks

28. Ordinary code in `promotion_ready` with latest `verdict: approve` does not emit `missing_approval`.
29. The same task with `verdict: changes_required` or a missing review emits `missing_approval`.
30. `reviewed` with `changes_required` does not emit `missing_approval`.
31. Output `promotion_decision` and `claim_action` remain null; diagnostics do not authorize promotion.

## Out of scope

Dashboard/`web/` changes, queue rewrites, runtime CLI, `poll.mjs`, adapters, store, policy, and new dependencies.
