# Paired context pilot, one repeat (2026-12-27)

Owner-approved run of the F-135 synthetic invoice-rounding task, `minimal` then `focused` (focus limit 8), through `benchmark()` one variant at a time with a stop on anything but a fully measured verified result (the F-153 gate). Official Claude Code through the plan-only wrapper, `claude-sonnet-5-6` requested.

| Variant | Status | input | output | cacheRead | cacheWrite | Total | Prompt bytes | Seconds |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| minimal | verified | 10 | 1750 | 141942 | 22888 | 166590 | 647 | 17.0 |
| focused | verified | 8 | 1716 | 108992 | 22554 | 133270 | 1046 | 15.0 |

Pins: factory `dd75ab2` (manifest says dirty because of an untracked directory in the checkout), target `59f51f6a88a733b0a15d31deacfe4d79fa7ceb96`, config SHA-256 `a6ae42e8…f26`, suite SHA-256 `70be7e58…bcf`, image `sha256:aa66f8f7cfaf…`.

**Reading.** `focused` used about 20% fewer total tokens, almost all of it cache reads. Under the pre-set retention rule it qualifies for repeated trials. It supports no efficiency claim: one tiny task, one repeat, fixed order, so cache and order effects are uncontrolled. The next step, if wanted, is several repeats with alternating order on more than one task.

The driver ran from outside the checkout and is not committed; receipts and run data stay on the owner laptop.
