# Architecture

Factory is a deterministic acceptance kernel around an adaptive solver, not a mandatory reasoning pipeline.

```mermaid
flowchart TD
    U[Dashboard or CLI] --> K[Kernel: pinned task and policy]
    K --> G[Optional graph hints]
    K --> S[Replaceable solver]
    G --> S
    S --> C[Candidate checkout]
    C --> P[Scope and patch validation]
    P --> V[Fresh checkout + frozen checks]
    V --> R[Fresh reviewer session]
    R --> E[Evidence and status]
    K --> DB[(SQLite events)]
    S --> DB
    V --> DB
    DB --> U
```

## Modules
- src/kernel.mjs: pins input, clones baseline, creates and checks candidate diff, verifies a fresh application of patch, records result. No agent declares acceptance.
- src/adapters.mjs: narrow subprocess interface to Pi, Claude Code and Cursor. CLI events are preserved; provider-specific accounting is normalized conservatively.
- src/store.mjs: SQLite WAL, run metadata, ordered events, cost aggregates. Data root is private to the local OS account.
- src/graph.mjs: deterministic tracked-file index and heuristic JavaScript/TypeScript relative import edges. This is **not** a semantic symbol graph. Optional path hints and bounded one-hop focus plans are benchmark treatments, not permission boundaries.
- src/context.mjs and context-cli.mjs: working-set operations, live search/read, optional Ctags declaration lookup, pinned graph traversal, SQLite evidence claims and per-call telemetry. Pi extension adds a native optional tool.
- src/server.mjs and web/: local prompt console and run inspection.
- src/benchmark.mjs: repeated paired trials using identical project checks and a pinned base.
- src/demo.mjs: deterministic fixture and zero-inference mock solver.

## Acceptance and freedom

A solver receives the task and policy, works in a candidate clone and returns a change. The kernel independently collects and scopes the diff, applies it to a clean clone, and evaluates trusted check definitions. Checks are frozen in host memory for the run. A passing test is evidence against the specified contract, not proof of full correctness. No checks means unverified. No change means no_change. Scope restrictions are admission checks, not hard containment for native agents.

After every check passes, a second, fresh agent session reviews the candidate (on by default for native adapters). It receives the original task, the frozen patch and the check results, marked as data, and never the solver transcript or summary. It works in its own temporary clone of the base with the patch applied, deleted afterwards. It returns `approve` or `changes_required` with findings; `verified` needs passing checks and `approve`, `changes_required` gives `rejected`, and a missing, unparseable, failed, timed-out or oversized review gives `unreviewed` (or `cancelled`). Review never upgrades a failed, unverified or no_change run. The reviewer setting is frozen in the run contract.

Reviewer restrictions differ by client. Claude: `--restricted --safe-mode --strict-mcp-config`, tools Read, Grep and Glob only. Pi: tools read, grep, find and ls; no MCP, context files, skills or project-local files; configured extensions still load and reads are not confined to the checkout. Cursor: no restriction is applied beyond the throwaway clone.

Solver and reviewer usage are kept apart in the result (`usage.solver`, `usage.reviewer`), and the run's usage becomes their sum, where any unknown part makes that count unknown.

The kernel makes no model calls itself beyond these solver and reviewer sessions. Model, provider, context mode and budget belong to the execution policy. Optional context aids should never become mandatory cognitive workflow. The minimal mode adds only task policy.

## Roadmap, in order

The owner trusts local agents for ordinary engineering work. Narrow context to improve productivity, not to deny authority. Keep independent acceptance, pinned baselines and protected research oracles because they are required for meaningful evidence. Hard host containment is out of scope unless explicitly requested.

1. Validate the three real CLI adapters against actual installed versions. Record fixture event streams with sensitive material removed; test CLI exit/error semantics, cancellations, token and cost completeness.
2. Context operating system: SCIP/Tree-sitter/CodeGraph adapters, indexed symbols and references with commit/provenance, query APIs and optional prefetch; persistent typed evidence graph with invalidation. The first tools profile now supplies shared CLI operations, optional Pi extension, declaration lookup and source-digest evidence records. Add productivity-scoped search/read tools and one-step expansion to full repository access; compare against unrestricted agents. See [context and focus](context.md).
3. Independent external acceptance oracles, protected test artifacts, baseline fail-to-pass checks, image digests, flake handling, and verifier integrity tests.
4. Measure context efficiency: observed file reads and search breadth, initial prompt bytes/tokens, graph query time, expansion frequency, and repeated discovery. Normalize provider events when exposed; distinguish missing telemetry from zero.
5. Improve observability: provider schema versions, tool/action normalization, per-turn/cache telemetry, redaction and retention, provider invoices/quota where supported, experiment dashboard and exports.
6. Optional bounded delegation, configurable resource policies, concurrent jobs, cancellation recovery and workspace leases. Add a hard cost limit only where the provider supports a trustworthy mechanism; never advertise estimates as a hard cap.
7. Self-improvement harness: independent benchmark controller, candidate factory revision vs pinned reference, held-out tasks, confidence intervals, guarded promotion. No self-modifying oracle.

Every cognitive scaffold has a hypothesis, comparator and retirement condition. Add infrastructure that makes good actions cheap; avoid encoding a fixed search strategy.

The projected profile separates the cognitive workspace from the full candidate execution workspace. Synchronization and explicit materialization are deterministic; final acceptance remains independent. This is an experimental productivity feature, not a security boundary.

## Claude Code default

The default solver is the official native Claude Code backend, run through the plan-only subscription wrapper (configured with FACTORY_CLAUDE_BIN); this preserves the solver/kernel boundary. The dashboard preselects it in native mode. The command line `--adapter` default is still `pi`. Pi remains available for other providers with confirmed included subscription usage and is installed via mise at a pinned version. Provider authentication is delegated to official clients, never extracted or copied. Native Cursor remains an optional comparator. Configured Pi extensions load normally; isolated extension sets are available for controlled experiments. See docs/providers.md.
