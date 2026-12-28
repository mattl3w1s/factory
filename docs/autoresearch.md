# Make Factory a product of Factory

## Research protocol

Keep the infrastructure that determines acceptance independent of the candidate solver. Measure total cost per correct outcome, not number of agents, tool calls or tokens alone.

1. Pin the baseline Factory commit, target repository commit, check definitions, CLI version, model and billing mode.
2. Define a single falsifiable hypothesis (e.g. optional graph hints reduce inference cost with no quality loss). Record a minimum worthwhile effect before running.
3. Establish paired control and treatment variants. Same task prompts, target base, acceptance criteria and model; alternate order and repeat. Preserve the minimal harness permanently.
4. Record every run, including failures, cancellations and missing telemetry. Compare verified rate, cost per verified result (only when known), time, cache use, and human interventions.
5. Use separate development and held-out tasks. Evaluate negative cases and deliberately defective patches. Do not modify held-out checks after seeing candidate results.
6. Produce a proposed change and evidence report. An independent reviewer agent checks and promotes under coordination/README.md; no self-approval, runtime self-update or autonomous spend in v0.1.

```sh
node src/cli.mjs benchmark --suite benchmarks/demo.json
```

The checked-in demo suite pairs mock minimal, graph, focused and tools runs; it tests data plumbing, not whether graph context helps. A real benchmark uses a registered target repo, its frozen checks, and a trusted external JSON suite. All tasks in one v0.1 suite share that project's check contract, so create separate suites/projects for distinct oracles.

```json
{
  "tasks":[{"id":"fix-1","prompt":"Repair the pinned regression."}],
  "variants":[
    {"id":"plain","adapter":"pi","context":"minimal","timeoutMs":300000},
    {"id":"graph","adapter":"pi","context":"graph","timeoutMs":300000}
  ],
  "repeats":3
}
```

```sh
FACTORY_TRUST_NATIVE=1 node src/cli.mjs benchmark --repo /path/to/target --suite /path/to/suite.json --out /private/path/report.json
```

Reports include each run ID, paired task/variant/repeat, pinned base, status, elapsed time, reported usage and context-tool measurements (calls, successful expansions, query time, response bytes and prompt bytes). These are not a measure of all native file reads. Unknown cost stays null, including cost per verified task. The runner itself does not perform statistics (see below), randomization beyond order reversal, cross-revision comparisons or automated decisions. Never interpret the demo timing as model performance.

## Offline paired statistics

The [benchmark statistics helper](tools/benchmark-stats.mjs) reads one or more saved reports and compares a named control with a named treatment. It runs no trials.

```sh
node docs/tools/benchmark-stats.mjs --control plain --treatment graph /private/path/report-1.json /private/path/report-2.json
node docs/tools/benchmark-stats.mjs --self-test
```

Trials are paired by task and repeat within each report. The output gives each variant's verified rate (every non-verified status counts against it), per-pair token differences (treatment minus control) for `input`, `output`, `cacheRead`, `cacheWrite` and their total, and a 95% percentile bootstrap interval for the mean total difference (10000 resamples, `--seed`, default 1).

It prints `no conclusion`, with reasons and no interval, when there are fewer than 5 complete pairs (`--min-pairs` can only raise this), when any compared trial lacks a token count or reports all zeros, or when a trial has no partner. Missing values are null, never zero. It rejects reports with different base commits, repeated run IDs, or a variant whose context or focus limit changes between trials.

Read the result narrowly. It concerns tokens, not correctness or price: a `treatment_verified_rate_lower` caveat means fewer tokens may come with fewer correct results. Failed trials stay in the token comparison. Pairs are resampled as if independent, so repeats of a few tasks say little about other tasks. Reports do not record adapter, model, prompts or checks, so the caller must confirm those match across reports.

## Offline paired-pilot sequencing

The [F-161 sequence helper](tools/paired-pilot-sequence.mjs) exercises the bounded invoice-rounding pair using synthetic fixtures only. Run its offline checks from the factory checkout:

```sh
node docs/tools/paired-pilot-sequence.mjs --self-test
```

The helper requires a synthetic readiness receipt with dispatch explicitly unauthorized and pinned factory/target revisions and manifest/config/suite digests. It checks receipt shape, not the underlying live prerequisites. An injected synthetic trial driver and receipt sink enforce at most one minimal trial followed by one focused trial (repeat 0, focus limit 8). Focused starts only after minimal is verified, all four canonical usage components are valid nonnegative safe integers with a positive safe total, and the partial receipt sink acknowledges the result. Missing prerequisites or callbacks, failed or invalid results, missing or invalid usage (including all-zero usage), or driver/sink errors stop the sequence without retries or automatic repeats. A sink failure leaves available partial evidence in memory, not proof of durable retention.

Use the [paired-context report helper](tools/paired-context-pilot-report.mjs) to interpret retained evidence as diagnostic only: unknown usage remains unknown, actual adapter/model/route/revision and oracle execution are not established by the synthetic sequence, and a single pair does not establish efficiency or promotion eligibility. The [launch preflight](tools/paired-context-pilot-launch.mjs) remains dry-run only. Real dispatch remains gated on F-151 readiness, independently verified F-152 Docker-on-owner-Mac evidence and the reviewed F-153 bounded dispatch contract (see the [coordination queue](../coordination/queue.json)); neither the sequence self-test nor this guide establishes those prerequisites. Preserve the minimal control and protected acceptance oracle unchanged.

## First self-hosting task

Start the factory against its own committed checkout using the provided config. Run `mise run verify-image` and verify Docker works. Ask an agent to improve the dashboard's graph rendering or docs, not the verifier. Review the resulting patch and acceptance evidence; apply manually. The starter policy protects core execution, verification, accounting, benchmark and tests. To change protected infrastructure, use a separately authorized workflow and a pinned external reference verifier, not the candidate's own modified test runner.

## Suggested first experiments

- Real Pi minimal versus optional path hints versus bounded working sets, with equal prompts and independent behavioral checks. Add focused search tools only if useful, and measure expansion friction rather than enforcement.
- Queryable structural code graph versus simple search; measure recall, resolution and total cost.
- Native solver comparison with clearly separated provider pricing and subscription usage.
- Test reliability: deliberately defective candidates, protected paths, symlinks, missing usage, timeouts and attempted oracle modification.

Keep research logs under research/ (small, sanitized summaries only). Raw data remains local. Proposed improvement manifests should state hypothesis, control, treatment, target metric, retention threshold, regression risks and rollback plan. Reevaluate on model or price changes. Delete compensatory scaffolds when they no longer earn their cost.

## Held-out benchmark tasks

The [benchmark task generator](tools/benchmark-tasks.mjs) makes one deterministic target with three independent defects, each two imports below a public function and among unrelated modules. It never launches a solver.

```sh
node docs/tools/benchmark-tasks.mjs --self-test
node docs/tools/benchmark-tasks.mjs --out /private/path/held-out
```

`benchmark()` applies one project's checks to every task in a suite, so there is no combined suite. Each `tasks/<id>/` holds its own `project.json` (with the oracle, outside the target) and `suite.json` (minimal and focused, two repeats in alternating order). All share one base commit. Run `benchmark` once per task with `--repo <out>/target --config <out>/tasks/<id>/project.json --suite <out>/tasks/<id>/suite.json`.

Running trials needs separate authorization and a budget. The defects and oracles are public in this repository, so they are held out only from a solver working on the generated target without access to the Factory checkout or the web; native adapters do not enforce that. The oracle imports candidate code into its own process, so it rejects the tested cheats but is not tamper-proof. The balance oracle probes `:` collisions only: a key joined with a rarer separator such as `|` or NUL passes although arbitrary strings could collide. Do not tune against these tasks after seeing results.
