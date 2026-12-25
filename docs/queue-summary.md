# Queue usage and delivery summary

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
