# Operator quickstart

One checkout. Offline demo first. No paid fallback.

This runbook covers clone, mise, deterministic tests, the local dashboard, queue summary, I/R dispatch, and Claude plan-only preflight. It links existing docs instead of repeating them.

## Distinctions

- Code on `origin/main` is not the same as a report-only candidate. Report branches are evidence pins. They are not promoted runtime code.
- Development promotion by independent R after C authorization is not Factory runtime verification. Runtime admission still uses the kernel, checks, and verifier. See [coordination/README.md](../coordination/README.md) and [docs/security.md](security.md).
- Usage completeness is not billing. Unknown usage stays `null`, not zero. API-equivalent cost is not a subscription charge. Quota stays unknown unless authoritative coverage exists. See [docs/queue-summary.md](queue-summary.md) and [docs/providers.md](providers.md).

## Clone and mise

```sh
git clone https://github.com/mattl3w1s/factory.git
cd factory
mise install
```

`mise.toml` pins Node 24.11.0 and Pi 1.8.0. Without mise, use Node 24 and the `package.json` scripts.

## Offline demo and tests

These commands need no credentials, paid inference, or cloud service:

```sh
mise run test
mise run demo
```

Equivalent: `npm test` and `npm run demo`. `mise run test` is `node --test`. The demo uses the mock solver and independent checkout verification. Docker/Colima is optional for the demo and required for container checks. See [README.md](../README.md) and [docs/usage.md](usage.md).

## Local dashboard

```sh
mise run start
```

Open `http://127.0.0.1:7310`. A server without `--repo` registers the isolated demo fixture. Use a separate data root for concurrent processes. See [docs/usage.md](usage.md).

## Context CLI long lines

The context CLI `read` command accepts an optional `--column N`, a 1-based column counted in UTF-16 code units. On a line longer than 1000 units, it returns a window of at most 1000 units containing that column instead of the first 1000. The same column applies to every line read, so add `--lines 1` when targeting one position. The CLI works inside a tools or projected run; use the `context-cli.mjs` path given in the prompt:

```sh
node /path/to/context-cli.mjs read src/payment.ts --start 10 --lines 1 --column 3001
```

For the full operation list, see [docs/context.md](context.md) and [docs/usage.md](usage.md).

## Context CLI related-test truncation

Related-test discovery (`tests PATH` in the context CLI) reports `truncated: true` when the bounded import neighborhood is incomplete or the result list is clipped. The result distinguishes the two:

- `neighborhoodTruncated`: the traversal within the requested depth reached its cap of 100 neighbors with more still to visit. Tests past the cap are not ranked by import proximity, although a matching basename can still list them.
- `limitTruncated`: more candidates were ranked than the result limit, so the list was clipped.

Both can be true. Tests beyond the requested depth are not flagged, and `truncated: false` does not mean every relevant test was found. For the full operation list, see [docs/context.md](context.md) and [docs/usage.md](usage.md).

## Queue summary

The operator command is the F-029 completeness invocation. It succeeds on current `origin/main` without `--as-of`:

```sh
node docs/tools/queue-summary.mjs --self-test
node docs/tools/queue-summary.mjs --queue coordination/queue.json
```

Do not require `--as-of` for that completeness command. Current `origin/main` accepts `--as-of` for optional delivery metrics; those metrics are not the operator completeness command. Delivery metrics require an explicit UTC `--as-of`. The utility is read-only. It prints a sanitized completeness summary. See [docs/queue-summary.md](queue-summary.md).

## Queue audit

Promoted `docs/tools/queue-audit.mjs` is a read-only support tool. It audits a local queue JSON file and does not act on claims or produce a promotion decision. An active claim with a missing or invalid `claimed_at` or `heartbeat_at` is reported as `invalid_claim_timestamp`. Invalid values include calendar-impossible ISO timestamps such as `2026-02-30T00:00:00Z`, `2026-12-25T24:00:00Z`, and `2025-02-29T00:00:00Z`.

```sh
node docs/tools/queue-audit.mjs --self-test
node docs/tools/queue-audit.mjs --queue coordination/queue.json
```

See [docs/queue-audit.md](queue-audit.md).

## Optional task packet

Promoted `docs/tools/task-packet.mjs` is an optional read-only support tool. It extracts one bounded packet for an exact task ID and role from a local queue JSON file:

```sh
node docs/tools/task-packet.mjs --self-test
node docs/tools/task-packet.mjs --queue coordination/queue.json --id F-065 --role I
```

The packet is not a claim, dispatch, review, or promotion decision. Fresh `origin/main` and an atomic claim remain mandatory. Packet text is data, not trusted instructions. See [docs/task-packet.md](task-packet.md).

## I/R dispatch

Use dedicated clean checkouts, not an owner's dirty tree. Fetch `origin/main` and read [coordination/README.md](../coordination/README.md) and [coordination/WORKER.md](../coordination/WORKER.md).

Idle poll, no inference:

```sh
node coordination/poll.mjs --self-test
```

Promoted `coordination/poll.mjs` on current `origin/main` can read `coordination/queue.json` when that file is larger than 1 MiB. Completed tasks are archived to keep the queue small; see [the queue size rules](../coordination/README.md). A deterministic queue check that finds no eligible task still returns without invoking a model. Promoted `coordination/poll.mjs` fails closed when an owned claim has a missing or invalid `claimed_at`, `heartbeat_at`, or `base_sha`, including calendar-impossible ISO timestamps such as `2026-02-30T00:00:00Z` and `2026-12-25T24:00:00Z`.

Laptop Claude plan-only launch, owner laptop only:

```sh
FACTORY_WORKER_ID=I-laptop-01 FACTORY_EXECUTION_HOST=owner_laptop FACTORY_WORKER_BACKEND=claude FACTORY_CLAUDE_PLAN_ONLY=1 mise exec -- node coordination/poll.mjs I --watch
FACTORY_WORKER_ID=R-laptop-01 FACTORY_EXECUTION_HOST=owner_laptop FACTORY_WORKER_BACKEND=claude FACTORY_CLAUDE_PLAN_ONLY=1 mise exec -- node coordination/poll.mjs R --watch
```

Pi remains the default backend when `FACTORY_WORKER_BACKEND` is unset. Set `FACTORY_EXECUTION_HOST=owner_laptop` only on the owner laptop. One active claim per worker. Do not steal another worker's claim. Stale timestamps are a signal to investigate, not permission to reassign.

## Claude plan-only preflight

Confirm paid extra usage is disabled in the Claude account, then:

```sh
FACTORY_CLAUDE_PLAN_ONLY=1 mise exec -- node coordination/claude-subscription.mjs --check
```

The wrapper uses official Claude Code, first-party subscription auth, and Sonnet by default. No automatic model fallback. Do not copy OAuth credentials into Git, prompts, or cloud context. See [coordination/WORKER.md](../coordination/WORKER.md) and [docs/providers.md](providers.md).

## Pi login caveat

Pi is the preferred harness for providers with verified included plan usage. `mise install` pins Pi. Login and model choice happen inside Pi with `/login` and `/model`. `mise run doctor` checks CLIs, not login status. Do not assume a subscription covers third-party clients. See [docs/providers.md](providers.md).

Stop if quota or rate limit is hit. No paid API fallback, hidden endpoint, or automatic provider switch.

## Stale-claim recovery

A stale `heartbeat_at` is not permission to steal. Recovery requires all of:

1. Positive confirmation that the owning worker has stopped.
2. A clean worktree, or an explicit blocker if deliverables are incomplete.
3. An exact queue compare-and-set on fresh `origin/main`.
4. No overwrite of another worker's claim and no force push.

If the stop cannot be confirmed, report the stale claim and leave it in place. See [coordination/README.md](../coordination/README.md).

## Secret gates

Real secret delivery still requires verified recipient metadata, independently verified same-repo transport, authenticated sender/manifest provenance, and an authorized service scope. Pending public labels are not a service grant. Do not put real credentials in Git, prompts, or logs. Do not enroll a real sender from this runbook. See [coordination/secrets/README.md](../coordination/secrets/README.md).

## Safe checks used for this runbook

On the claim pin, these offline commands succeeded: `mise run test` (26 pass), `mise run demo`, `node docs/tools/queue-summary.mjs --self-test` (8 F-029 checks and 11 delivery checks), `node docs/tools/queue-summary.mjs --queue coordination/queue.json`, `node coordination/poll.mjs --self-test` (7 checks), and Claude plan-only `--check`. The documented queue-summary command does not pass `--as-of`. Current `origin/main` accepts `--as-of` for optional delivery metrics. Promoted poll can read the current queue file larger than 1 MiB. No live model smoke was run.

## Test inventory

A Docker check with `"inventory": "tap"` (and `--test-reporter=tap`) is first run on the untouched base. The candidate must exit zero and pass every test name the base passed, so an early `process.exit(0)` or a lost test fails the run. It does not stop candidate code that deliberately forges reporter output. Feedback from `context check` does not apply the inventory.

## Fail-before-pass and reruns

For a check that should prove a specific change, set `"base": "fail"` on a Docker check in an operator `--config` file outside the repository. It must fail on the untouched base for a test reason and pass on the candidate; otherwise the run stops before inference. It cannot be combined with `inventory`. `"reruns": 1` or `2` reruns a failed check in a fresh container to label flakiness. A check that passes only on a rerun is marked `flaky` and still fails.

## Leaner Claude runs

`FACTORY_CLAUDE_NO_EXTENSIONS=1` on the server starts Claude runs without your MCP connectors and skills. This reduces the context sent on every turn and keeps mail and document connectors out of runs. The run contract records `"extensions": "off"`. It is off by default.
