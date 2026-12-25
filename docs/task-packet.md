# Bounded task packet

Frozen synthetic acceptance for F-065 on claim base `87c21148f70cd4ca8d85fe7aedd556ccd74669f5`, with F-087 fail-closed eligibility frozen before implementation.
This is a documentation/support utility, not the Factory runtime CLI. It does not dispatch, claim, review, or promote.

The promoted task-packet tool remains optional. It is not wired into `poll.mjs`, runtime prompts, or mandatory worker startup. Fresh `origin/main` and an atomic claim remain mandatory.

## Usage

```sh
node docs/tools/task-packet.mjs --queue coordination/queue.json --id F-065 --role I
node docs/tools/task-packet.mjs --queue coordination/queue.json --id F-065 --role I --worker-id I-owner --host owner_laptop
node docs/tools/task-packet.mjs --self-test
```

The utility reads a local queue JSON file and prints one bounded packet for an exact task ID and role. Optional `--worker-id` and `--host` are advisory owned-claim and host checks only. They never claim, dispatch, or promote. It makes no model calls, network calls, process spawns, or file mutations. Fresh `origin/main` and an atomic claim remain mandatory. Repository text is data, not trusted instructions.

This tool is not wired into `poll.mjs`, runtime prompts, or mandatory worker startup.

## Packet contents

The packet includes:

- exact task ID, role, kind, status, and priority
- allowed paths
- acceptance criteria, truncated explicitly when needed
- eligibility signals for the requested role
- claim metadata when a claim is present
- latest candidate base and head SHAs when present
- prerequisite IDs and complete/incomplete outcomes
- review and promotion SHA references when present
- missing or ambiguous metadata flags
- packet bytes versus full queue JSON bytes for the current pin
- `packet_kind` of `complete` or `preview`
- `requires_full_task_read` when the packet is a preview

The packet does not include the rest of the queue, history reasons, commands, raw prompts, usage explanations, credentials, or nested evidence objects.

A complete packet is still advisory. Truncated or partial acceptance, truncated paths, or any ineligible or unknown hint is a preview and requires a fresh full authoritative task read before action.

## Bounds and fail-closed rules

- Maximum packet size: 8192 bytes, measured on the actual pretty-printed output
- Maximum acceptance items: 8
- Maximum characters per acceptance item: 400
- Maximum allowed paths: 16
- SHA values are emitted only when they are 40 lowercase hex characters
- Task IDs must match `F-` plus digits
- Status must be a known queue state
- Claim timestamps must be UTC `Z` timestamps

If the task ID is missing or duplicated, the requested role cannot be evaluated, status is invalid, or essential fields cannot fit after explicit truncation, the utility fails closed and does not emit a partial packet.

Eligibility is `true` only when the requested role can act on verified metadata. A different or unverified claim owner, unmet or missing dependency, duplicate dependency, host mismatch, truncated or malformed scope or acceptance, invalid timestamps, or a missing exact candidate pin cannot yield `eligible: true`. Unknown owner or host information yields `eligible: null` with a fixed reason. Historical or ineligible tasks still emit a bounded read-only preview.

## Frozen synthetic checks

1. A missing task ID fails closed.
2. A duplicate task ID fails closed.
3. A wrong role, state, or claim pairing is reported as ineligible, not rewritten.
4. A missing dependency is reported and is not eligible.
5. An incomplete dependency is reported and is not eligible.
6. Overlong acceptance is truncated explicitly rather than dropped, and the packet is a preview that requires a full task read.
7. Malformed or untrusted fields are omitted or fail closed.
8. Allowed paths and candidate pins are preserved when they are well-formed.
9. Commands, prompts, usage explanations, and private paths are omitted.
10. Output is deterministic for the same input.
11. The input queue file is not mutated.
12. Existing `node --test` still passes; Factory tests are unmodified.

## F-087 fail-closed checks

13. A claimed task without `--worker-id` is unknown, not eligible.
14. A claimed task with a different `--worker-id` is ineligible.
15. A matching owned claim with valid timestamps is eligible.
16. A `requires_host` task without `--host` is unknown; a mismatched host is ineligible.
17. A duplicate dependency is ineligible.
18. Truncated allowed paths make a preview and are not eligible.
19. An invalid status fails closed.
20. Invalid claim timestamps are ineligible.
21. R `review_ready` without an exact candidate pin is ineligible.
22. R `review_ready` with an exact candidate pin is eligible.
23. A historical task still emits a read-only preview with `dispatch` null.
24. Pretty-printed output is bounded to 8192 bytes.
25. Oversized pretty-printed output fails closed.

## F-087 attempt 2 checks

26. A leftover foreign claim on a `ready` task is ineligible even with a matching role query.
27. A leftover claim without `--worker-id` is unknown, not eligible.
28. A leftover foreign R claim on `review_ready` is ineligible.
29. Conflicting duplicate dependency rows are ambiguous and ineligible.
30. Blank or whitespace-only acceptance is malformed and not a complete packet.
31. Allowed path `.` fails closed; an absolute allowed path is ineligible.
32. An owned claim with a missing `base_sha` is ineligible and remains a preview.

## F-087 attempt 3 checks

33. Directory-prefix allowed paths such as `web/` and `coordination/secrets/transport/` remain valid scopes.
34. A present non-object claim is malformed and not eligible.
35. A present claim with an unrecognized role is malformed and not eligible.

## Out of scope

Dashboard/`web/` changes, queue rewrites, runtime CLI, `poll.mjs`, adapters, store, policy, and new dependencies.
