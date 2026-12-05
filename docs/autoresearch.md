# Make Factory a product of Factory

## Research protocol

Keep the infrastructure that determines acceptance independent of the candidate solver. Measure total cost per correct outcome, not number of agents, tool calls or tokens alone.

1. Pin the baseline Factory commit, target repository commit, check definitions, CLI version, model and billing mode.
2. Define a single falsifiable hypothesis (e.g. optional graph hints reduce inference cost with no quality loss). Record a minimum worthwhile effect before running.
3. Establish paired control and treatment variants. Same task prompts, target base, acceptance criteria and model; alternate order and repeat. Preserve the minimal harness permanently.
4. Record every run, including failures, cancellations and missing telemetry. Compare verified rate, cost per verified result (only when known), time, cache use, and human interventions.
5. Use separate development and held-out tasks. Evaluate negative cases and deliberately defective patches. Do not modify held-out checks after seeing candidate results.
6. Produce a proposed change and evidence report. Human reviews and promotes; no automatic self-update or autonomous spend in v0.1.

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

Reports include each run ID, paired task/variant/repeat, pinned base, status, elapsed time, reported usage and context-tool measurements (calls, successful expansions, query time, response bytes and prompt bytes). These are not a measure of all native file reads. Unknown cost stays null, including cost per verified task. The runner does not yet perform statistics, randomization beyond order reversal, cross-revision comparisons or automated decisions. Never interpret the demo timing as model performance.

## First self-hosting task

Start the factory against its own committed checkout using the provided config. Pre-pull node:24.11.0-bookworm and verify Docker works. Ask an agent to improve the dashboard's graph rendering or docs, not the verifier. Review the resulting patch and acceptance evidence; apply manually. The starter policy protects core execution, verification, accounting, benchmark and tests. To change protected infrastructure, use a separately authorized workflow and a pinned external reference verifier, not the candidate's own modified test runner.

## Suggested first experiments

- Real Pi minimal versus optional path hints versus bounded working sets, with equal prompts and independent behavioral checks. Add focused search tools only if useful, and measure expansion friction rather than enforcement.
- Queryable structural code graph versus simple search; measure recall, resolution and total cost.
- Native solver comparison with clearly separated provider pricing and subscription usage.
- Test reliability: deliberately defective candidates, protected paths, symlinks, missing usage, timeouts and attempted oracle modification.

Keep research logs under research/ (small, sanitized summaries only). Raw data remains local. Proposed improvement manifests should state hypothesis, control, treatment, target metric, retention threshold, regression risks and rollback plan. Reevaluate on model or price changes. Delete compensatory scaffolds when they no longer earn their cost.
