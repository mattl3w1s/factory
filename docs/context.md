# Context as a productivity system

Factory narrows attention, not authority. Keep minimal mode as the permanent control; enable additional capabilities only if they help.

## Profiles

| Profile | Behavior |
|---|---|
| minimal | Native agent discovery, no task-specific hints or Factory context tools. |
| graph | Lexical path hints. |
| focused | Up to three matched seeds and direct import neighbors, capped at eight. |
| tools | Focused profile plus optional deterministic context operations and a per-run expandable working set. |

The tools profile works through a shared command-line interface with every native adapter; Pi also receives a registered factory_context tool. Claude and Cursor can use the CLI through their ordinary shell tools. Native tool access is unchanged. Provider integration requires local smoke testing.

## Commands

Inside a tools-mode run, the assembled prompt contains the absolute executable path for context-cli.mjs. The FACTORY_CONTEXT_SESSION environment identifies the current session. For concision, examples below use CTX as shorthand for that full node command; it is not a preinstalled shell alias.

```sh
CTX focus
CTX files payment
CTX search idempotency
CTX search idempotency --all
CTX symbols PaymentService --all
CTX refs PaymentService --all
CTX read src/payment.ts --start 10 --lines 60
CTX neighbors src/payment.ts --depth 2
CTX expand src/payment.ts --depth 2
CTX expand src/billing
CTX evidence payment
CTX remember src/payment.ts "Payment retry uses an idempotency key"
```

For Pi, the same operations use factory_context with action and named arguments (all:true, path, query, depth, limit, start, lines, direction, statement, backend). No mandatory sequence. Direct reads work outside focus. Expand adds files or directories plus optional graph neighbors, or * for the entire repository. With no matched focus, searches use the whole repository. Results are bounded and labeled when truncated. Live search includes tracked and unignored untracked files; ignored dependencies, binary files and files larger than 512 KiB are skipped. Native tools are available for larger reads or other formats.

## Index backends and evidence

The graph is a pinned initial checkout snapshot of relative JavaScript/TypeScript imports; it is not a semantic call graph and will not reflect edits during a run. Search and read inspect live files. Symbol declarations use Universal Ctags JSON if installed, with a labeled regex fallback (or backend=regex to force it). Install on macOS with brew install universal-ctags; mise run doctor checks availability. Ctags JSON is optional; no npm package is required. References are lexical identifier matches, not resolved usages. Results label their provenance.

Knowledge records are stored in a local per-source-repository SQLite database keyed by the canonical checkout path. Each claim cites a file, its content SHA-256, base revision, originating run and date. Repeated identical claims deduplicate. Evidence lookup marks the source unchanged or stale/missing by comparing live content, including candidate edits. An unchanged source does not establish that a claim is true: all records remain proposed, not automatically verified. Claims from rejected candidates may persist but retain their source digest and run attribution. Do not use them as an acceptance oracle.

## Measurements

Every context operation emits a context.tool event with parameters, scope, duration, bounded response bytes, result count and error/truncation information. The dashboard Context activity tab shows the initial focus and aggregate calls, expansions, query time and bytes. Benchmark reports capture these metrics plus assembled prompt bytes. This measures Factory tool activity, not all native reads or internal provider tokens. Unknown native activity is not zero. Compare end-to-end verified success, latency and cost, not simply how many graph calls were made.

## Next experiments

1. Compare minimal, focused and tools profiles on real tasks, including tasks with misleading locality and nonlocal invariants. Retire techniques that do not improve verified outcomes.
2. Integrate commit-keyed persistent SCIP or CodeGraph indexes, exact symbol IDs and references, test relationships, and incremental refresh. Current Ctags runs on demand, not a persistent semantic index.
3. Add optional task/decision/evidence links and independently verified knowledge promotion; maintain source-digest invalidation.
4. Provide a bounded delegation primitive with fresh sessions, optional child working sets, disjoint candidate patches and artifact handoffs. Keep expansion instant and optional.
5. Normalize native tool events and measure context actually consumed where observable. Do not introduce mandatory workflow or read denial.
