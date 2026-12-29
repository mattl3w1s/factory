# Laptop workers (I and R)

Dispatched workers follow [ROLE-I.md](ROLE-I.md) or [ROLE-R.md](ROLE-R.md): `poll.mjs` claims the task without inference and `work.mjs` records handoffs. Dispatched Claude workers get shell and file tools only: no MCP connectors or skills. Ordinary approved candidates are merged by `promote.mjs` without a model. Routine coordinator transitions are made by `coordinate.mjs` on each poll check, also without a model (see README.md). The implementer waits to start new code while earlier code is unmerged; `FACTORY_PARALLEL=1` turns that off. This file is for operators and for workers started by hand.

Use Pi as standard harness. On every invocation fetch origin/main and read AGENTS.md, coordination/README.md, this file and relevant roadmap sections. Read your task with `node docs/tools/queue-task.mjs --id F-000`; touch queue.json only through scripts. Never infer on idle polling if a deterministic queue check can establish there is no eligible task. Promoted `coordination/poll.mjs` can read `coordination/queue.json` when that file is larger than 1 MiB. Each worker instance has a unique ID (role + hostname + session suffix, sanitized). Run one worker per role initially; use dedicated worktrees, not your owner's dirty checkout.

Promoted `docs/tools/queue-audit.mjs` is a read-only support tool. It audits a local queue JSON file and does not act on claims or produce a promotion decision. Completed tasks are archived (see README.md), so hydrate to a file outside the checkout and audit that file. An active claim with a missing or invalid `claimed_at` or `heartbeat_at` is reported as `invalid_claim_timestamp`. Invalid values include calendar-impossible ISO timestamps such as `2026-02-30T00:00:00Z`, `2026-12-25T24:00:00Z`, and `2025-02-29T00:00:00Z`. A stale heartbeat remains a signal to investigate and is not permission to steal a claim.

```sh
node docs/tools/queue-audit.mjs --self-test
node docs/tools/queue-audit.mjs --queue coordination/queue.json
```

See [docs/queue-audit.md](../docs/queue-audit.md). Queue audit does not replace `coordination/poll.mjs` eligibility checks.

I: choose one ready task whose dependencies are complete, claim atomically on main per README, then work in isolated candidate branch based on exact claim base. Read relevant contracts. Implement only requested scope; use minimal context initially, cheap search, expand as necessary, avoid redundant model calls and speculative scaffolds. When done run node --test and task checks. Publish only sanitized bounded candidate/evidence branch and queue submission containing candidate ref, base/head SHA, summary, changed paths, commands/results, missing evidence, measured usage, elapsed time, provenance and remaining limitations. No automatic promotion by I. If blocked, record reason and work remaining; no unlimited retries. One task per invocation.

R: choose review_ready before promotion_ready (or resume your owned claim). Claim atomically, start fresh independent reviewer context pinned to candidate SHA and base. Read diff and task acceptance, inspect scope and test oracle; reproduce checks independently, distinguish asserted vs observed evidence. Report verdict approve/changes_required/block, concrete findings, commands/results, exact reviewed SHA, provenance, usage and limitations. Do not change candidate. When C sets promotion_ready, follow promotion procedure in README, independently test exact integration and push reviewed scoped changes directly to main without PR. Record promoted SHA and verification. Never promote your own implementation or protected-path changes. No weakening tests. Review is not model voting: focus on issues that matter and use deterministic checks first.

Both: do not claim unrelated work or mutate owner's checkout. Stop after one task or when idle. For long work periodically update heartbeat; on restart resume only your own claim with intact worktree/evidence or report blocker. Budget: use owner-selected authenticated subscription routing; no new paid API billing, provisioning, quota bypass, hidden endpoint or automatic provider fallback. If quota/rate-limit hit, record it and stop until owner/provider permits. No extra experimental paid runs without separate budget authorization. Store raw traces locally; committed summaries never include private data. On public GitHub, only publish evidence that is safe to share.

## Tool output cap
Dispatched Claude workers get `BASH_MAX_OUTPUT_LENGTH=12000`. A value the operator already set is kept. `FACTORY_TOOL_OUTPUT_CAP=0` turns the cap off (the control). Pi workers are unchanged.

Observed with Claude Code 2.1.358 against a local mock API (no model or paid usage): a successful command printing 20000 characters arrived whole without the variable; with 12000 the worker received a 2 KB preview of the start plus the path of a file holding the full output. The CLI's own help for the `bashOutputMaxChars` setting says the variable alone only sizes the read-back window, which does not match this observation, so recheck after a CLI upgrade. That setting, if present, replaces the variable.

Hypothesis (unmeasured): the cap lowers input and cache-read tokens per completed task without lowering the rate of accepted candidates. Compare capped and control dispatches on those token counts in the usage ledger below. Not measured: token savings, quality, extra turns spent reading saved files, failed-command output and live subscription sessions. Missing usage is unknown, not zero.

First look (2026-12-28, usage ledger, not a controlled comparison): medians for dispatches before and after the cap and the review-diff prompt went live together. Reviewer (63 before, 8 after): estimated cost $0.21 to $0.16, cache-read tokens 237k to 137k. Implementer (43 before, 7 after): $0.34 to $0.31, cache read 290k to 249k, turns 10 to 15. The tasks differ, the sample after is small and the two changes cannot be separated, so this is a lead to test, not a measured saving. No control dispatches were run.

## Optional local usage ledger
To record token counts per dispatch, copy `docs/tools/claude-usage-shim.mjs` from a reviewed main to a path outside every checkout, make it executable, and set `FACTORY_CLAUDE_REAL_BIN` to that copy and `FACTORY_USAGE_LEDGER` to an absolute file outside every checkout before starting a worker. The ledger holds counts only. It is writable by the worker account, so treat it as indicative, not evidence. Unset both variables to turn it off.

## Launch prompts
Implementation: "You are I, a Factory development worker. Read coordination/README.md and WORKER.md on current origin/main, then process exactly one eligible implementation task from coordination/queue.json. Claim before working; submit evidence and stop. Do not promote."

Review: "You are R, a fresh independent Factory review/promotion worker. Read coordination/README.md and WORKER.md on current origin/main, then process exactly one eligible review or authorized promotion from coordination/queue.json. Claim before working. Verify independently and report evidence; stop after the task."

Use the same prompt in separate Pi sessions. A host scheduler or a shell loop can invoke them only when work is actionable; these instructions do not start a daemon or configure your provider.

## Deterministic poll launcher
Use separate clean dedicated clones/worktrees for I and R. After pulling main and mise install/authentication, run each in its own terminal or host supervisor with stable distinct worker ID:
```sh
FACTORY_WORKER_ID=I-laptop-01 mise exec -- node coordination/poll.mjs I --watch
FACTORY_WORKER_ID=R-laptop-01 mise exec -- node coordination/poll.mjs R --watch
```
The launcher checks remote queue once per minute, only invokes Pi for eligible work, and stops on Pi failure or incomplete handoff to avoid burning subscription capacity. Omit --watch for one dispatch check. No model invoked on idle. Promoted poll can read a queue file larger than 1 MiB. Promoted `coordination/poll.mjs` fails closed when an owned claim has a missing or invalid `claimed_at`, `heartbeat_at`, or `base_sha`, including calendar-impossible ISO timestamps such as `2026-02-30T00:00:00Z` and `2026-12-25T24:00:00Z`. Check launcher selector offline: node coordination/poll.mjs --self-test. Actual Pi/Git auth must be tested on laptop. Stable claim schema: task.claim = {role, worker_id, claimed_at, heartbeat_at, base_sha}; clear claim only at handoff, preserving it under attempts or reviews. Recovery follows README rules.

## Claude subscription or Pi worker backend

On the owner's laptop, install the official Claude Code CLI and authenticate directly with `claude auth login`. Disable paid extra usage in the account settings before any unattended job. Confirm setup via `FACTORY_CLAUDE_PLAN_ONLY=1 mise exec -- node coordination/claude-subscription.mjs --check`. Do not copy OAuth credentials to the cloud or Git.

```sh
FACTORY_WORKER_ID=I-laptop-01 FACTORY_EXECUTION_HOST=owner_laptop FACTORY_WORKER_BACKEND=claude FACTORY_CLAUDE_PLAN_ONLY=1 mise exec -- node coordination/poll.mjs I --watch
FACTORY_WORKER_ID=R-laptop-01 FACTORY_EXECUTION_HOST=owner_laptop FACTORY_WORKER_BACKEND=claude FACTORY_CLAUDE_PLAN_ONLY=1 mise exec -- node coordination/poll.mjs R --watch
```

Run in separate clean dispatch checkouts. Select either backend explicitly; absence defaults to Pi. Each Claude task uses official headless Claude Code, preflights subscription status, caps the invocation at 25 turns, and stops if it cannot hand off; no paid fallback. The owner explicitly authorizes `--dangerously-skip-permissions` for these unattended dispatch invocations on the actual owner laptop (`FACTORY_EXECUTION_HOST=owner_laptop`); other hosts retain acceptEdits. This gives the native process normal host-account authority; dedicated worktrees are not a sandbox. Do not globally change Claude permissions, extract credentials, bypass billing controls, or weaken candidate verification/promotion. No model invocation at idle. Set FACTORY_EXECUTION_HOST=owner_laptop **only on the actual owner laptop**; remote Cursor agents must never claim a task marked requires_host=owner_laptop. Existing cloud agents can keep working on all other eligible tasks using their current native harness. Report actual backend/routing and quota coverage, not assumed billing.

Owner update: the official Claude plan-only wrapper explicitly defaults to Sonnet; no Fable/other automatic fallback. Exactly one additional bounded Sonnet smoke is authorized in the specific laptop task. Routine first owner-laptop recipient fingerprint verification is delegated to R: independently derive from the local identity, compare full candidate recipient/fingerprint, check modes/ownership, and prove possession using synthetic data; report pinned candidate and sanitized evidence. No cloud identity or private key may be trusted or published. Do not wait for a manual fingerprint approval unless there is mismatch, suspicious replacement, ambiguous origin or other material exception. Real credentials remain scoped; plaintext and private keys never enter Git or logs. Owner now authorizes only age-encrypted envelopes with opaque metadata under coordination/secrets/envelopes/ in this same Factory repository, after independent transport verification and service-scope authorization. Do not create auxiliary repositories merely for secret storage.
