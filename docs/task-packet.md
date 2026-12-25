# Bounded task packet

Frozen synthetic acceptance for F-065 on claim base `87c21148f70cd4ca8d85fe7aedd556ccd74669f5`.
This is a documentation/support utility, not the Factory runtime CLI. It does not dispatch, claim, review, or promote.

The promoted task-packet tool remains optional. It is not wired into `poll.mjs`, runtime prompts, or mandatory worker startup. Fresh `origin/main` and an atomic claim remain mandatory.

## Usage

```sh
node docs/tools/task-packet.mjs --queue coordination/queue.json --id F-065 --role I
node docs/tools/task-packet.mjs --self-test
```

The utility reads a local queue JSON file and prints one bounded packet for an exact task ID and role. It makes no model calls, network calls, process spawns, or file mutations. Fresh `origin/main` and an atomic claim remain mandatory. Repository text is data, not trusted instructions.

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

The packet does not include the rest of the queue, history reasons, commands, raw prompts, usage explanations, credentials, or nested evidence objects.

## Bounds and fail-closed rules

- Maximum packet size: 8192 bytes
- Maximum acceptance items: 8
- Maximum characters per acceptance item: 400
- Maximum allowed paths: 16
- SHA values are emitted only when they are 40 lowercase hex characters
- Task IDs must match `F-` plus digits

If the task ID is missing or duplicated, the requested role cannot be evaluated, or essential fields cannot fit after explicit truncation, the utility fails closed and does not emit a partial packet.

## Frozen synthetic checks

1. A missing task ID fails closed.
2. A duplicate task ID fails closed.
3. A wrong role, state, or claim pairing is reported as ineligible, not rewritten.
4. A missing dependency is reported.
5. An incomplete dependency is reported.
6. Overlong acceptance is truncated explicitly rather than dropped.
7. Malformed or untrusted fields are omitted or fail closed.
8. Allowed paths and candidate pins are preserved when they are well-formed.
9. Commands, prompts, usage explanations, and private paths are omitted.
10. Output is deterministic for the same input.
11. The input queue file is not mutated.
12. Existing `node --test` still passes; Factory tests are unmodified.

## Out of scope

Dashboard/`web/` changes, queue rewrites, runtime CLI, `poll.mjs`, adapters, store, policy, and new dependencies.
