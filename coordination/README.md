# Factory development dispatch

Owner direction (2026-12-24): maximize verified engineering outcomes per unit of subscription usage; make work, decisions, usage and delivery evidence easy to inspect. Pursue autonomous verification and promotion, not mandatory planning or heavyweight multi-agent workflows. This dispatch layer coordinates development of Factory; it is not the runtime Factory kernel and does not change its trust model.

## Roles
- C: hourly remote coordinator; prioritize, refill, reconcile, accept review and authorize eligible promotions. See COORDINATOR.md.
- I: laptop implementer, Pi-first, one task at a time; follow WORKER.md.
- R: laptop independent reviewer and integration promoter; fresh session per candidate, never the same implementation session/worker. Follow WORKER.md.
- Owner: exceptions only, especially protected oracle changes, material roadmap changes, new spending, and unclear or risky scope.

`coordination/queue.json` on origin/main is the single source of dispatch truth. It is a public repository: do not publish plaintext credentials, private keys, account identifiers, private prompts, logs, paths or source from other repositories. The owner permits only encrypted age envelopes and sanitized non-sensitive metadata under coordination/secrets/envelopes/ for authorized service scopes. Record sanitized evidence and actual metadata; unknown is null with explanation.

## Queue size and archive
Completed tasks are stubs in `queue.json` (`id`, `title`, `kind`, `priority`, `depends_on`, `status`, `requires_host`, `archived.sha256`). Their full bodies are write-once files in `coordination/archive/tasks/`. Read one task with `node docs/tools/queue-task.mjs --id F-000`; never load the whole queue into model context. Before audit or summary, rebuild the full queue outside the checkout: `node docs/tools/queue-archive.mjs hydrate /path/outside/queue-full.json`. C archives newly completed tasks with `node docs/tools/queue-archive.mjs archive` and commits the archive files with the queue (part of the queue-only commit rule). Do not edit archived files; to reopen a task, restore its object into `tasks[]` and delete its file in one commit.

## State machine
blocked -> ready -> claimed -> submitted -> review_ready -> reviewing -> reviewed -> (complete for report-only tasks OR promotion_ready for eligible code) -> promoting -> complete.
C alone releases dependencies, moves submitted to review_ready, accepts reviewed reports, authorizes promotion, and records final completion after checking origin/main. I may claim ready and submit/mark blocked. R may claim review_ready, submit reviewed, claim promotion_ready and record promoted (C then completes). R can request corrections with actionable findings in reviewed; C returns to ready preserving history. Any role may report a blocker; only C releases it. awaiting_approval is never claimable. A task marked promoted is not complete until C checks integration evidence. Separate attempts/review records are append-only; no overwrite of prior evidence. One active claim per worker; use unique worker ID and UTC timestamps, including heartbeat for long work. A stale timestamp is a signal to investigate, not permission to steal. Explicitly verify worker stopped before reassigning; report stale claims to owner when uncertain.

## Concurrency
Use a dedicated clean dispatch worktree per worker, distinct from code worktrees. Fetch origin/main, read the actual remote queue, choose the highest priority eligible item (lower priority number first), then make a queue-only commit on the fetched head. Normal non-force push to origin main; confirm your exact claim is remote before spending time. If rejected, fetch, reconstruct just your intended entry change against fresh remote queue and re-evaluate; never overwrite another claim or force push. Never reset a worktree containing deliverables. Coordinator uses fresh blob-SHA compare-and-set or non-force pushes; on conflict reread and retry. Queue commits do not authorize candidate promotion. An implementation uses an isolated branch from the recorded origin/main base; only permitted paths may change. Publish a candidate branch for review, without secrets. Record exact base/head SHAs. No PR required. Do not modify coordination files on candidate branches.

## Acceptance and autonomous promotion
The owner explicitly authorizes this development workflow to promote routine scoped changes to main after independent review and independent verification. This limited authorization overrides prior no-automatic-push/merge wording ONLY for queue commits, candidate branch publication and the gated R promotion below; not for autonomous Factory runtime admission. Always preserve the existing kernel/solver boundary and project deny list in .factory/project.json. Protected changes follow the rule below. No weakening or editing the oracle to pass. No implicit spending or API fallback.

### Protected changes
The owner pre-approves changes to protected paths (kernel, policy, verifier, benchmark, adapters, store, server, CLI, configuration and coordination scripts) without human review (2026-12-28). Conditions:
- The task's `allowed_paths` names each protected file; a broad prefix does not count.
- A fresh independent R session reviews the exact candidate.
- The base tests are the oracle. Existing test files are never edited or deleted (new test files are allowed). R runs the base revision's tests against the candidate code, then the full candidate suite.
- `promote.mjs` refuses protected paths, so an R worker merges them by hand and repeats both test runs on the integrated tree.

Editing an existing test, or removing or loosening a check, image or deny rule, still needs the owner.

For ordinary code, R independently inspects the exact candidate diff against pinned base and acceptance criteria, verifies changed paths against policy, and runs the original base test oracle on a clean integration checkout (candidate may not modify tests). Run node --test and applicable deterministic task-specific checks, ideally baseline failing vs candidate passing. Record commands, expected outcomes, observed results, failures and missing checks. R's review is independent of I; no self-certification. C inspects review, scope, evidence, exact commit and provenance and only then sets promotion_ready. R claims it, fetches latest main, applies only reviewed candidate commits/diff onto a clean integration worktree, checks for interference, reruns preserved baseline and independent task checks on the exact proposed integration, and pushes normally to main only if all required checks pass and current main is still ancestor of proposed integration. If conflicts, changed material code, failed checks, changed reviewed diff, or non-fast-forward, stop and obtain new independent verification/review as appropriate; retry only from fresh main, never force. Record integrated commit SHA and evidence in queue separately on fresh main; if push succeeded but queue update failed, reconstruct from main, do not duplicate. C checks the integration commit on main before marking complete and releasing code-dependent work. Reports need not be merged; pin their reviewed evidence branch SHA. No automatic deployments.

All submissions and review/coordination records require actual agent provenance: worker/session ID, role, harness/version, model/provider/version or alias, routing mode, effort, scope of contribution, evidence source and uncertainty. Include measured usage (input/output/cache when exposed), wall time, retries, intervention count, verification commands and results, and subscription/usage coverage; unavailable values are null, not zero. No claimed performance gain without comparator, controlled measurement and uncertainty. Public evidence is sanitized; full traces stay local.

## Cleanup after merge
`docs/tools/branch-cleanup.mjs` deletes remote candidate branches and clean local worktrees of code tasks that are `promoted` or `complete`, whose `integrated_sha` is on origin/main and whose head is still the reviewed head. Everything else is kept and counted by reason; `main` is never deleted. Ignored files count as unclean, and locked worktrees stay. `poll.mjs` runs it for the just-merged task after a promotion; a failure is only logged.

One-off sweep, from a checkout on the laptop (list first, then apply):

    node docs/tools/queue-archive.mjs hydrate /tmp/factory-queue.json
    node docs/tools/branch-cleanup.mjs /tmp/factory-queue.json
    node docs/tools/branch-cleanup.mjs /tmp/factory-queue.json --apply

`hydrate` reads the checkout's queue, so update the checkout to origin/main first.

## Initial priorities
1. Reliable local Pi/subscription usage accounting and observability baseline. No vendor quota claim without evidence.
2. Dashboard visibility: deliverable evidence, run status, model/routing, usage completeness, time and verification status.
3. Deterministic idle polling and scoped retrieval to minimize unnecessary inference; measure against minimal context control.
4. External oracle/promotion hardening and self-improvement with held-out evaluation. Maintain stable reference; optimize correct results per quota unit, not token reduction alone.
Keep the roadmap in docs/architecture.md and AGENTS.md constraints authoritative except the explicit scoped promotion authorization above. Prefer small deliverables; avoid duplicative dispatch and recurring model calls when idle.

## Unattended secret delivery
See coordination/secrets/README.md. The owner's request authorizes separately scoped non-runtime tools under coordination/secrets/transport/ and publication of public recipient metadata under coordination/secrets/recipients/. This path exception applies only to those external development artifacts, not to .factory/project.json, runtime verifier, tests or other protected code. Transport promotion requires independent synthetic end-to-end and negative tests against a preserved acceptance contract, plus ordinary baseline checks. For routine first registration on the already-authorized owner laptop, the owner delegates fingerprint verification to an independent laptop R worker, with local rederivation, fingerprint comparison and synthetic proof of possession pinned to the exact candidate. C may publish the reviewed public registry entry as verified on main only after checking that evidence; this is a narrow owner-authorized exception to queue-only C writes, not permission to trust a cloud key or modify an existing identity. Pending public recipients are not trusted until that verification; escalate unexpected replacement/mismatch, ambiguous origin or compromise. No routine owner fingerprint click is required. Real secret delivery requires verified recipient metadata, independently verified transport, authenticated sender/manifest provenance and authorized service scope; encrypted envelopes live in this same Factory repo, not in a separate repo. Public ciphertext is permanent even if deleted; use opaque identifiers and short-lived revocable scoped credentials. never commit plaintext or identities, never handle credentials through model prompts or raw logs. Local generation, encryption and injection should be deterministic without additional model calls. Continue all routine synthetic development while awaiting genuine trust decisions. Only material decisions (unapproved spend, irreversible external disclosure, new sensitive credentials/privileges, unexpected trust changes, protected oracle changes) should pause the affected work.
