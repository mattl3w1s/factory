# Factory

Local, evidence-driven software engineering. **Deterministic acceptance; freedom of search.** Factory owns execution contracts, evidence, candidate admission and verification. Context narrowing is a productivity optimization, not an access-control system. Agents remain replaceable solvers.

## Start in two minutes

Requires Git. Mise installs pinned Node 24 and Pi 1.8.0 automatically. Docker/Colima is optional for the demo and required for container verification. Before running the self-host `baseline-tests` check, build its image once with `mise run verify-image`. No npm dependencies, credentials, paid inference or cloud service are needed for the demo.

```sh
git clone https://github.com/mattl3w1s/factory.git
cd factory
mise install
mise run test
mise run demo
mise run start
```

Open **http://127.0.0.1:7310**. The mock solver edits an isolated fixture; the verifier applies the resulting patch to a fresh checkout and checks the expected file. The original fixture stays unchanged. Inspect the submitted prompt, activity stream, usage, patch and code graph.

Without mise: use Node 24 and run `npm test`, `npm run demo`, `npm start`. No npm install is necessary.

## Use real agents

Claude Code is the dashboard's default solver, run through the [plan-only subscription wrapper](docs/providers.md#claude-plan-only-setup-owner-laptop) with no paid API fallback. Set up the wrapper and set `FACTORY_CLAUDE_BIN` to it before starting the server; without that setting Factory runs the plain `claude` executable, with no plan preflight. The command line's `--adapter` default is still `pi`. Pi remains available for other providers with confirmed included subscription usage. For Pi workloads, run `mise install`, then `mise exec -- pi` to configure authentication with `/login` and choose a model with `/model`. Use `mise run models` to list models. See [provider guide](docs/providers.md) for Cursor subscription bridges and optional direct CLI comparison adapters. Factory never extracts or stores subscription credentials.

For a trusted repo with an approved `.factory/project.json` configuration:

```sh
FACTORY_TRUST_NATIVE=1 node src/cli.mjs serve --repo "$PWD"
```

The dashboard selects Claude Code by default when native mode is enabled; use it with the [plan-only preflight wrapper](docs/providers.md#claude-plan-only-setup-owner-laptop) and leave the model blank or enter `sonnet`. For another provider with confirmed included plan usage, select Pi and enter a provider/model ID or leave the model blank to use Pi's configured default. Cursor remains optional. Native clients run as your local account; the opt-in acknowledges that this is not security containment. The focus is productive engineering rather than hard sandboxing. Choose Minimal, Graph hints, Focused working set, or Context tools + focus. All allow the solver to explore the repository freely. Context tools are available through a shared CLI and optional Pi extension; no inference is used for retrieval. The Pi `factory_context` tool's `read` action accepts an optional `column` (1-based UTF-16 column) and returns a bounded window around that column on long lines. Related-test discovery (the `tests` action) reports `truncated: true` when its bounded import neighborhood is incomplete because the traversal cap was reached, or when the result list is clipped to the requested limit; the result distinguishes the two as `neighborhoodTruncated` and `limitTruncated`, and both can be true. Neither flags tests that lie beyond the requested depth, so `truncated: false` does not mean every relevant test was found. See [context and focus](docs/context.md) and [execution assumptions](docs/security.md).

Factory pins the repository HEAD when it starts and uses independent local clones. Commit the baseline before starting. Dirty/untracked source files are not included. Runtime candidates are never automatically merged or pushed. Inspect the patch and apply manually from the intended base with `git apply --check /path/to/candidate.patch` then `git apply /path/to/candidate.patch`.

## Self-improvement

```sh
mise run benchmark
# or
node src/cli.mjs benchmark --suite benchmarks/demo.json
```

See [self-hosting and autoresearch](docs/autoresearch.md). Use a stable reference verifier and paired benchmarks to evaluate optional scaffolds; do not allow candidates to edit their own grading oracle. The demo benchmark validates plumbing, not model quality.

## Documentation

- [Operator quickstart](docs/operator-quickstart.md)
- [Architecture and roadmap](docs/architecture.md)
- [Running and configuring projects](docs/usage.md)
- [Providers and subscription billing](docs/providers.md)
- [Context and productive focus](docs/context.md)
- [Execution assumptions and verification boundaries](docs/security.md)
- [Autoresearch and self-hosting](docs/autoresearch.md)
- [Agent instructions](AGENTS.md)
- [Queue contract audit](docs/queue-audit.md)
- [Unattended development workers on macOS](docs/unattended-laptop.md)
- [One-shot runtime job bridge](docs/runtime-job-bridge.md)
- [Remote dashboard through Cloudflare](docs/remote-dashboard.md)
- [Cloud reviewer toolchain recovery (Linux x86_64)](docs/cloud-review-toolchain.md)

Promoted `docs/tools/queue-audit.mjs` is a read-only support tool. It audits a local queue JSON file and does not act on claims or produce a promotion decision. An active claim with a missing or invalid `claimed_at` or `heartbeat_at` is reported as `invalid_claim_timestamp`, including calendar-impossible ISO timestamps such as `2026-02-30T00:00:00Z`, `2026-12-25T24:00:00Z`, and `2025-02-29T00:00:00Z`.

```sh
node docs/tools/queue-audit.mjs --self-test
node docs/tools/queue-audit.mjs --queue coordination/queue.json
```

## Current status

v0.1 is a minimal local vertical slice: loopback dashboard, replaceable CLI solver adapters, durable SQLite traces, heuristic import graph, optional context hints, focused working sets, shared context tools, optional Ctags declarations, persistent evidence claims, candidate patch admission, independent checkout verification, and paired benchmark runner. Native provider adapters require live compatibility and authentication testing on your machine. Real-time dollar enforcement, hard security isolation (not a near-term goal), resolved semantic symbol graphs, independently verified knowledge records, dynamic delegation, external holdout oracles, multiple concurrent workers and automatic research promotion are **not implemented**. Cost values are reported estimates where available, not invoices; private vendor prompts and reasoning are not necessarily observable.

### Experimental projected workspace

Choose **Projected workspace** in the dashboard to start a solver with a physically narrower file view while retaining the complete candidate for checks and verification. Set the initial focus file cap and expand as needed without approval. Compare against minimal and scoped-first tools via the benchmark suite. See [context profiles](docs/context.md).

## Asynchronous development of Factory

See [coordination contract](coordination/README.md), [current dispatch queue](coordination/queue.json), [laptop worker launch instructions](coordination/WORKER.md), and [secret delivery](coordination/secrets/README.md). The owner-authorized external workflow uses independent review and verification before routine candidate promotion; this is distinct from Factory v0.1's runtime candidate admission and does not automatically promote protected verifier/policy changes. The poll launcher checks Git without inference when idle. Promoted `coordination/poll.mjs` can read `coordination/queue.json` when that file is larger than 1 MiB. Completed tasks are archived to keep the queue small; see [the queue size rules](coordination/README.md). Promoted `coordination/poll.mjs` fails closed when an owned claim has a missing or invalid `claimed_at`, `heartbeat_at`, or `base_sha`, including calendar-impossible ISO timestamps such as `2026-02-30T00:00:00Z` and `2026-12-25T24:00:00Z`. Use separate clean laptop checkouts for I and R.

The [one-shot runtime job bridge](docs/runtime-job-bridge.md) is separate from that development workflow: it invokes Factory’s existing CLI for one explicitly approved local recipe and returns a receipt; it does not poll GitHub, publish receipts, or promote patches. The built-in mock path is synthetically verified; actual native Claude bridge execution still requires the owner Mac, confirmed plan-only settings, official subscription preflight, and a live local runtime check. The unattended-worker and cloud reviewer runbooks above document setup and recovery procedures, not currently running workers or native readiness.
