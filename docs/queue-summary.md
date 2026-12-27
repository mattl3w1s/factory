# Queue usage and delivery summary

On a queue with archived tasks, run `node docs/tools/queue-archive.mjs hydrate /path/outside/queue-full.json` first and pass that file as `--queue`; the raw file gives false errors and understated totals.

Frozen synthetic acceptance for F-029 on claim base `9e8e5ae1096f4262eb3a6f0f2fc94b43bbc139ad`.
This is a documentation/support utility, not the Factory runtime CLI.

## Usage

```sh
node docs/tools/queue-summary.mjs --queue coordination/queue.json
node docs/tools/queue-summary.mjs --self-test
node docs/tools/queue-summary.mjs --queue coordination/queue.json --as-of 2026-12-25T00:00:00Z
node docs/tools/queue-summary.mjs --queue coordination/queue.json --as-of 2026-12-25T00:00:00Z --since 2026-12-24T00:00:00Z
```

The utility reads a local queue JSON file and prints a bounded sanitized summary. Pretty-printed output stays bounded as `coordination/queue.json` grows past 1 MiB. At most 200 task IDs and 50 claim-age rows are emitted; extra rows set `task_ids_truncated`, `claims_truncated`, and `output_truncated`. If pretty-printed output would still exceed 65536 bytes, the utility fails closed. It makes no model calls, network calls, or file mutations. The F-029 completeness invocation does not require `--as-of`. Delivery metrics require an explicit UTC `--as-of`. Optional `--since` starts the interval and is valid only with `--as-of`. Completeness labels are unchanged: missing usage stays unknown, and numeric zero stays known. Claim age still does not authorize reassignment.

## Completeness rules

Derived from the six usage fields: `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reported_cost`, `subscription_coverage`.

- `unknown`: usage is missing, or none of the six fields is a valid number
- `partial`: at least one field is a valid number, and at least one is `null` or absent
- `complete`: all six fields are valid numbers, including zeros
- A reported numeric `0` is known, not missing
- `null` is never converted to zero
- Malformed, non-finite, or negative values are flagged
- API-equivalent cost is not a subscription charge
- Quota stays unknown unless an authoritative coverage value is present

Attempts, reviews, and promotions use separate denominators. History is preserved and not rewritten.

## Frozen synthetic checks

1. Unknown: all-null usage is labeled `unknown`.
2. Partial: mixed numeric and null fields are labeled `partial`.
3. Known zero: a numeric `0` remains known and can contribute to `partial` or `complete`.
4. Complete: six numeric fields are labeled `complete`.
5. Missing or malformed records are flagged, not treated as zero.
6. Empty queue emits zero counts and empty task lists.
7. Output omits raw prompts, commands, private paths, and raw usage explanations.
8. Existing `node --test` still passes; Factory tests are unmodified.

## Delivery metrics

The completeness summary without `--as-of` omits delivery metrics. When `--as-of` is present, the summary also reports:

- completed report counts versus independently promoted code counts
- submission, review, and promotion counts inside the UTC window
- known latency denominators and medians for submitted-to-reviewed matching candidate SHA, reviewed-to-integrated, and integration-to-C-completion where evidence exists
- claim age and last recorded heartbeat age from `--as-of`, without assuming activity or authorizing reassignment

Unknown timestamps are omitted from latency. Invalid or out-of-order timestamps are flagged. Median uses known latencies only.

## Frozen F-051 synthetic checks

1. Empty queue emits zero delivery counts.
2. Missing timestamps are omitted from latency denominators.
3. Invalid timestamps are flagged and omitted.
4. Out-of-order timestamps are flagged and omitted.
5. Multiple attempt or review revisions match on candidate SHA.
6. Unmatched review SHA is flagged and omitted from submitted-to-reviewed latency.
7. A present claim reports age and last heartbeat without authorizing reassignment.
8. `--since` excludes earlier events from window counts.
9. Known-zero usage remains known under the F-029 completeness rules.
10. Output omits raw prompts, commands, private paths, and raw usage explanations.
11. Existing F-029 self-test checks still pass.

## Token totals

`--token-totals` adds a `token_totals` object. Without the flag the output is unchanged.

```sh
node docs/tools/queue-summary.mjs --queue coordination/queue.json --token-totals
```

It is grouped by `attempts`, `reviews` and `promotions`, then by delivery category. Each cell has `records` and, for `input_tokens`, `output_tokens`, `cache_read_tokens` and `cache_write_tokens`, a `known` count, an `unknown` count and a `sum`. A missing, `null`, negative, fractional or non-numeric value is unknown. `sum` is `null` when nothing was measured and `0` only when zero was measured.

Categories are decided per record:

- `report`: the task kind is `report`, whatever the paths
- `docs_only`: a `code` task where every pinned changed path is `README.md` or a `.md` file under `docs/`
- `code_tool`: a `code` task where every pinned changed path is a script (`.mjs`, `.cjs`, `.js`, `.jsx`, `.ts`, `.tsx`, `.sh`, `.py`) or a non-Markdown file under `src/`, `web/`, `extensions/`, `tests/` or `docs/tools/`
- `unknown_mixed`: everything else, including a tool change that also edits its docs, other paths such as `coordination/WORKER.md`, missing, empty or unsafe paths, no pinned SHA, and other task kinds

Attempts and reviews use `candidate.head_sha` and `candidate.changed_paths`. Promotions use `integrated_sha` and `paths`. Paths are never taken from `allowed_paths`.

The totals cover every recorded record, like the completeness counts. `--as-of` and `--since` do not filter all-time `--token-totals`. Those flags still start delivery metrics, and `--window-token-totals` uses them as inclusive window bounds. The totals include failed and retried attempts. They are partial recorded snapshots, not complete usage, cost or remaining subscription quota, and categories are not a controlled comparison.

## Window token totals

`--window-token-totals` adds a `window_token_totals` object. The flag requires both `--as-of` and `--since`. Without the flag, default output and all-time `--token-totals` stay unchanged.

```sh
node docs/tools/queue-summary.mjs --queue coordination/queue.json --as-of 2026-12-25T00:00:00Z --since 2026-12-24T00:00:00Z --window-token-totals
```

Both timestamps must be real UTC values. `since` must not be later than `as-of`. Missing either bound, an impossible calendar timestamp, or a reversed interval fails closed.

The window groups records by `attempts`, `reviews` and `promotions`, then by the same delivery categories as `--token-totals`. Attempts use `submitted_at`, reviews use `reviewed_at`, and promotions use `promoted_at`. Both ends of `[since, as-of]` are inclusive. Each canonical token field has `known`, `unknown` and `sum`. A missing, `null`, negative, fractional or non-numeric value is unknown. `sum` is `null` when nothing was measured and `0` only when zero was measured.

Noncanonical cache alias sums stay separate in `window_token_totals.cache_alias_diagnostic` and are never added to the canonical window sums. That diagnostic is omitted when no in-window record has an alias. Per-role `excluded` counts report `outside_window`, `missing_timestamp` and `invalid_timestamp` without record IDs or paths.

Each snapshot is selected by when it was recorded, so its tokens may have been used before the window. These snapshots are not whole sessions, billed cost, quota or exact consumption during a wall-clock window.

## Frozen F-114 synthetic checks

1. Docs-only retries are summed; `null` stays apart from measured zero; cache read and write are separate.
2. Measured zero is a known zero.
3. Promotion records are categorized from promotion paths.
4. Tool and code paths, with invalid and missing usage.
5. Report tasks stay `report`.
6. Mixed, missing, empty, other, unsafe, unpinned and `null` records are `unknown_mixed`.
7. Cells with no measurement have a `null` sum, and per-role record counts match the completeness counts.
8. Input is not mutated and default output is unchanged.
9. Token totals contain no explanations, prompts, identities or paths.
10. Output stays bounded on a 5000-task queue.

## Reported routing coverage

`--reported-routing-coverage` adds a `reported_routing_coverage` object. Without the flag that object is absent.

```sh
node docs/tools/queue-summary.mjs --queue coordination/queue.json --reported-routing-coverage
```

The coverage is all-time: it counts every recorded record. `--as-of` and `--since` do not filter it, even when supplied. Those flags keep their effect on delivery and window metrics.

Counts are grouped by `attempts`, `reviews` and `promotions`, then by one of three buckets:

- `reported_cloud`: the record's routing label is on the tool's cloud allowlist
- `reported_owner_laptop`: the record's routing label explicitly reports the owner laptop and is on the tool's owner-laptop allowlist
- `unknown_ambiguous`: everything else, including missing, conflicting, uncertain or unrecognized labels

Labels are read from `provenance.routing` and `agent_provenance.routing`; if both are present, they must fall in the same bucket. A label must match a complete allowlist entry, ignoring case and outer whitespace. A new spelling or added qualifier stays unknown until it is reviewed and added. Worker ID, provider, subscription and generic native or Linux wording do not establish a host.

Each bucket has these counts of recorded snapshots:

- `records`
- `records_with_any_known_token` and `records_without_known_tokens`
- a `known` and an `unknown` count for each of `input_tokens`, `output_tokens`, `cache_read_tokens` and `cache_write_tokens`

A token field is known when it is a nonnegative safe integer, so a measured zero is known. Missing, `null`, negative, fractional or non-numeric values are unknown. Noncanonical cache aliases are excluded. There are no token sums.

The coverage object does not print raw routing strings. It reports what records say about themselves. It does not attest the host or verify the route actually used, including whether it was native, and it says nothing about consumption, quota, billing or performance.

## Related queue audit

Promoted `docs/tools/queue-audit.mjs` is a separate read-only support tool. It audits a local queue JSON file and does not act on claims or produce a promotion decision. It does not change the completeness or delivery rules above.

```sh
node docs/tools/queue-audit.mjs --self-test
node docs/tools/queue-audit.mjs --queue coordination/queue.json
```

See [docs/queue-audit.md](queue-audit.md).

## F-090 output-bound checks

1. A queue with more than 200 tasks keeps `task_count` and truncates `task_ids` with `output_truncated`.
2. Completeness labels for numeric zero remain known.
3. Pretty-printed output over 65536 bytes fails closed.
4. The input queue file is not mutated.

## Out of scope

Dashboard/`web/` changes, queue rewrites, runtime CLI, adapters, store, policy, and new dependencies.
