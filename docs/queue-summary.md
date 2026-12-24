# Queue usage and delivery summary

Frozen synthetic acceptance for F-029 on claim base `9e8e5ae1096f4262eb3a6f0f2fc94b43bbc139ad`.
This is a documentation/support utility, not the Factory runtime CLI.

## Usage

```sh
node docs/tools/queue-summary.mjs --queue coordination/queue.json
node docs/tools/queue-summary.mjs --self-test
```

The utility reads a local queue JSON file and prints a bounded sanitized summary. It makes no model calls, network calls, or file mutations.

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

## Out of scope

Dashboard/`web/` changes, queue rewrites, runtime CLI, adapters, store, policy, and new dependencies.
