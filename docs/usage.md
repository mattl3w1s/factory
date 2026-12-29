# Running Factory

## Local prerequisites

Install mise and Git, then `mise install`. The Node runtime supplies SQLite, HTTP, test runner and subprocess APIs. For Docker checks, start Docker Desktop or Colima (e.g. `colima start`), then pre-pull the trusted check image. `mise run doctor` checks CLIs, not login status or actual Docker connectivity.

```sh
mise run start
# dashboard http://127.0.0.1:7310
```

A server without --repo always registers the isolated demo fixture. Set --data or FACTORY_DATA to a private directory if desired (default ~/.local/share/factory). Use separate data roots for concurrent server/CLI invocations; v0.1 does not implement cross-process workspace locks. Run one server per data root.

## A managed repository

Commit the desired baseline. Add a trusted project config (or pass --config pointing outside the repo):

```json
{
  "name": "example",
  "policy": {"allow":["src"],"deny":["tests","src/security"]},
  "checks":[
    {"id":"test","kind":"docker","image":"node:24.11.0-bookworm-slim","argv":["node","--test"],"timeoutMs":120000}
  ]
}
```

### Independent review

A native run whose checks all pass is reviewed by a second agent session, which spends additional subscription quota. `verified` then also requires its approval; otherwise the status is `rejected` or `unreviewed` (see [architecture](architecture.md)). Configure it in the project config:

```json
{"review": false}
```

turns it off (the minimal control), and `{"review": {"adapter": "claude", "model": "sonnet"}}` chooses the reviewer. Without `review`, the reviewer uses the solver's adapter and model. A reviewer on a different adapter uses that client's default model unless one is given. The mock adapter reviews only when `review` is configured. The reviewer has the run timeout to itself. A review prompt (task, patch and check results) over 120,000 bytes is not sent and the run is `unreviewed`. The verdict, findings and reviewer model are in the run result and the `review.*` events; the CLI also prints them to stderr.

In the dashboard, `rejected` and `unreviewed` are finished, not-verified states. The run details show whether a review is in progress, then the verdict, findings, reviewer model and solver, reviewer and total usage. A run without a review record is marked not reviewed.

Use an image containing your dependencies and runtime. Container verification runs with no network, read-only source, non-root UID, bounded CPU, memory and process count and writable /tmp. A clean dependency installation is not performed. Prebuild/pull a trusted image; pin by digest for stronger reproducibility. Tests that need writable project directories require a custom check image/workflow. Ensure check commands and assertions actually cover desired behavior. Protect baseline test files with policy; externally held acceptance suites are a follow-up.

```sh
FACTORY_TRUST_NATIVE=1 node src/cli.mjs serve --repo ~/projects/my-project
FACTORY_TRUST_NATIVE=1 node src/cli.mjs run --repo ~/projects/my-project --adapter claude --prompt "Fix the parser regression"
```

No automatic commits, merges or pushes. The server pins HEAD at startup. Restart to choose a different revision. Use a clean source repo and avoid launching simultaneous processes against the same Factory data root.

## Inspecting runs

Dashboard: project/base, prompt submission, solver/model/context/timeout, run history, reported cost/tokens, cancel, raw events with filter, submitted prompt, patch and graph. Activity refreshes every 1.5 seconds. Raw logs may contain sensitive material. The list and metrics cover the latest 200 runs. Cost totals are partial when some runs lack cost data.

Files: ~/.local/share/factory/factory.sqlite; runs/<uuid>/candidate.patch; runs/<uuid>/graph.json. The candidate and verification clones are removed after normal completion. A process crash may leave clones behind. Interrupt status does not guarantee that native descendants have stopped. Review local processes before restarting.

The dashboard is intentionally local-only. Do not expose it through a reverse proxy or port forwarding. It has a loopback host check and per-session POST token, not multi-user authentication.

## Run efficiency report

`docs/tools/run-efficiency.mjs` reads the Store SQLite database in a data directory read-only and prints JSON. It makes no model calls.

```sh
node docs/tools/run-efficiency.mjs --data ~/.local/share/factory
node docs/tools/run-efficiency.mjs --data ~/.local/share/factory --run RUN_ID
node docs/tools/run-efficiency.mjs --self-test
```

Each run shows status, adapter, context, turns, tool calls by tool name, distinct files read, the four token counts and cache-read share, `cache_read / (input + cache_read + cache_write)`. It does not print prompts, tool input or output, file paths or file contents.

- `null` means not reported or not observable, never zero.
- `distinct_files_read_by_read_tool` counts only the provider's read tool, excluding calls reported as errors. Files read through shell commands or search tools are not observable.
- `event_stream_complete: false` means no terminal provider event was stored (for example after a timeout), so turn, tool and file counts are lower bounds. `turns_is_lower_bound` is `true` for a turn count from such a stream and `null` when turns are unknown.
- `tokens_complete: false` means the token counts may be partial. Pi counts are summed per message.
- Turns are Claude's reported `num_turns` or the number of Pi `turn_end` events. These are not necessarily comparable. Cursor turns and cache-read share are `null`.

Pi and Cursor parsing has been tested with synthetic events only.

The [benchmark statistics helper](tools/benchmark-stats.mjs) treats every `failed` or `cancelled` trial as missing usage, whatever counts it carries, so such a pair leads to `no conclusion`. Reports do not name the adapter or the failure cause, and an interrupted Pi trial can hold partial counts. This also excludes trials that only failed verification.

## Context profiles

Minimal leaves context discovery to the native solver. Graph hints supplies matching paths. Focused working set supplies a bounded deterministic list of matching files and immediate import neighbors, with the instruction to start there and expand freely as needed. All are optional productivity strategies; none restricts actual native CLI reads. The focus selection is persisted in the activity stream as context.focus. For CLI runs use --context focused. See [context and focus](context.md).

Graph hints and focus seeds match the prompt against tracked file paths, with no model calls. Original whole-word lexical matches remain first. Paths with no whole-word match can also match on compound identifier parts (camelCase, PascalCase, acronym and underscore), so `retry the payment` can reach `PaymentRetry.ts` and `http server` can reach `HTTPServer.ts`. For focus seeds (focused, tools and projected profiles), full paths named in the prompt come before other matches, and naming one turns compound matching off for that plan. See [docs/context.md](context.md) for the limits and the full operation list.

The tools profile adds the shared context CLI and optional Pi extension. Select Context tools + focus in the UI or --context tools on a CLI run. The Context activity tab shows only Factory context operations, not all agent reads. See docs/context.md for operations and optional Universal Ctags setup.

The context CLI `read` command accepts an optional `--column N`, a 1-based integer column counted in UTF-16 code units. It applies to every line in the requested range, so read one line when targeting a position in it. On a line longer than 1000 units, `read` then returns a window of at most 1000 units containing that column instead of the first 1000. Inside a tools or projected run, using the context CLI path given in the prompt:

```sh
node /path/to/context-cli.mjs read src/payment.ts --start 10 --lines 1 --column 3001
```

See [docs/context.md](context.md) for the full operation list and the returned fields.

Related-test discovery (`tests PATH` in the context CLI) returns candidates, not coverage, and reports `truncated` when its answer is known to be incomplete for either of two reasons, shown separately. `neighborhoodTruncated` means the bounded import neighborhood is incomplete: it stopped at 100 neighboring files within the requested depth, so tests past that point were not ranked from imports. `limitTruncated` means the ranked list was clipped to the result `--limit`. Raising `--limit` can clear `limitTruncated` but does not lift the neighborhood cap. A `false` value does not mean every relevant test was found. See [docs/context.md](context.md) for the full operation list.

For stronger context narrowing, select **Projected workspace** or run with `--context projected --focus-limit 3`. The native agent starts in a separate materialized file view. Use context expand to reveal more and context check to execute configured checks against the synchronized full candidate. See [context](context.md) for limitations. The default remains the unrestricted minimal profile.

## Optional task packet

Promoted `docs/tools/task-packet.mjs` is an optional read-only support tool. It extracts one bounded packet for an exact task ID and role from a local queue JSON file:

```sh
node docs/tools/task-packet.mjs --self-test
node docs/tools/task-packet.mjs --queue coordination/queue.json --id F-065 --role I
```

The packet is not a claim, dispatch, review, or promotion decision. Fresh `origin/main` and an atomic claim remain mandatory. Packet text is data, not trusted instructions. See [docs/task-packet.md](task-packet.md).

## Queue audit

Promoted `docs/tools/queue-audit.mjs` is a read-only support tool. It audits a local queue JSON file and does not act on claims or produce a promotion decision.

```sh
node docs/tools/queue-audit.mjs --self-test
node docs/tools/queue-audit.mjs --queue coordination/queue.json
```

An active claim (status `claimed`, `reviewing` or `promoting`) with a missing or invalid `claimed_at` or `heartbeat_at` is reported as an `invalid_claim_timestamp` error. This includes calendar-impossible ISO timestamps such as `2026-02-30T00:00:00Z`, `2026-12-25T24:00:00Z`, and `2025-02-29T00:00:00Z`. The finding appears in the JSON output and does not change the exit status, so read `counts.error` and `codes`.

See [docs/queue-audit.md](queue-audit.md).

## Queue summary

Promoted `docs/tools/queue-summary.mjs` is a read-only support tool. It prints a bounded sanitized completeness summary from a local queue JSON file. Missing usage stays unknown. A reported numeric zero stays known. The completeness invocation does not require `--as-of`. Delivery metrics require an explicit UTC `--as-of`.

```sh
node docs/tools/queue-summary.mjs --self-test
node docs/tools/queue-summary.mjs --queue coordination/queue.json
node docs/tools/queue-summary.mjs --queue coordination/queue.json --as-of 2026-12-25T00:00:00Z
node docs/tools/queue-summary.mjs --queue coordination/queue.json --token-totals
node docs/tools/queue-summary.mjs --queue coordination/queue.json --as-of 2026-12-25T00:00:00Z --since 2026-12-24T00:00:00Z --window-token-totals
node docs/tools/queue-summary.mjs --queue coordination/queue.json --token-totals --reported-routing-coverage
node docs/tools/queue-summary.mjs --queue coordination/queue.json --as-of 2026-12-25T00:00:00Z --since 2026-12-24T00:00:00Z --window-reported-routing-coverage
```

`--token-totals` adds all-time sums of recorded token snapshots. `--as-of` and `--since` do not filter those all-time totals. `--window-token-totals` requires both `--as-of` and `--since` and adds sums for records timestamped within that inclusive window. Without the window flag, default output and all-time `--token-totals` stay unchanged. In both kinds of totals, an unmeasured value is unknown, not zero, and a sum with nothing measured is `null`.

`--reported-routing-coverage` adds all-time counts of recorded attempts, reviews and promotions by reported provenance routing label (`reported_cloud`, `reported_owner_laptop`, `unknown_ambiguous`). It uses the same conservative label rules as the implementation. Labels come from recorded metadata only; they are not verified execution route, quota, billing or subscription spend. `--as-of` and `--since` do not filter all-time routing coverage.

`--window-reported-routing-coverage` is separate from all-time routing coverage. It requires both `--as-of` and `--since`, uses the same inclusive per-role timestamp window as `--window-token-totals` (`submitted_at` for attempts, `reviewed_at` for reviews, `promoted_at` for promotions), and adds a `window_reported_routing_coverage` object with the same per-role route cells and canonical token known/unknown field counts. Each role also reports `excluded` counts for records with a missing, invalid or outside-window timestamp. Without this flag, combined with window token totals or not, prior sections stay unchanged.

Window snapshots are selected by when they were recorded. They are not whole sessions, billed cost, quota or exact consumption during a wall-clock window.

### Input failures and sanitized output shape (F-180 / F-178)

The CLI fails closed on bad input: it writes a single fixed category line to stderr, sets a nonzero exit code, and prints no summary JSON on stdout. Categories include `missing_queue`, `invalid_arguments`, `delivery_requires_as_of`, `queue_unreadable`, `queue_invalid_json`, `queue_invalid_shape`, `queue_changed`, `summary_failed`, and window flags may add `window_requires_since_and_as_of`, `invalid_window_timestamp`, or `reversed_window`. Messages do not include raw parser errors, file paths, queue content, or stack traces.

`queue_invalid_shape` rejects a non-object queue, a non-array `tasks` list, non-object task entries, non-array non-null `attempts` / `reviews` / `history`, or a non-object non-null `promotion`. Legacy missing or `null` collections remain valid and are treated as empty; malformed usage inside an otherwise valid record still follows the existing unknown, partial, and flagged accounting rather than aborting the whole summary.

Displayed `task_ids` and delivery claim IDs are limited to `F-` plus digits only. Unrecognized status strings roll into a fixed `unknown` count key. Malformed or non-public task IDs are omitted from `task_ids` (and from safe delivery claim IDs) even when the task’s attempts, reviews, and promotions are still counted in role buckets—omission is not proof that no work exists.

The live queue may be larger than 1 MiB. Completed tasks are archived to keep the queue small; see [the queue size rules](../coordination/README.md). Field-by-field summary semantics and the reserved human-readable guide live in [docs/queue-summary.md](queue-summary.md) (F-170); this section documents operator CLI behavior only.

### Structured completion evidence and legacy coverage (F-187)

Delivery metrics with `--as-of` include `integrated_to_complete` latency only for `complete` tasks when a **valid completion interval** can be derived. Missing or rejected evidence stays **unknown** (not zero, not quota, and not proof that no work happened).

**Precedence:** if any `history` row **owns** the key `terminal_evidence` (including `null` or malformed values), the tool uses **only** the latest such row by array order. It does not search older rows and does not fall back to legacy `Accept`/`Complete` reason prefixes for that task.

**Optional structured terminal row** (on a C `history` entry with strict calendar-valid `date` matching window parsing):

```json
"terminal_evidence": {
  "schema": 1,
  "actor_role": "C",
  "event": "task_complete",
  "verification_outcome": "passed",
  "pins": { "code_integrated_sha": "<40 hex>" }
}
```

For **code** tasks, `pins` must contain exactly `code_integrated_sha`, matching `promotion.integrated_sha` and `promotion.reviewed_head` equal to the latest approved independent R review head, with promotion and review `commands` arrays present and non-empty strings in `command`, `expected`, and `observed`. The completion start timestamp is `promotion.promoted_at`. For **report** tasks, `pins` must contain exactly `report_reviewed_head_sha` matching the latest approved review head and there must be **no** `promotion` object; the start timestamp is `review.reviewed_at`.

Structured metadata is **not** independent proof of execution, billing, or host. It records what the queue JSON claims under the fixed validator in `queue-summary.mjs`.

**Legacy coverage:** when no `terminal_evidence` key appears on any `history` row, the tool keeps the historical rule: latest `history.reason` starting with `Accept` or `Complete`, with start `promotion.promoted_at` or the last review `reviewed_at`. Existing queues without structured rows behave as before; **no historical backfill** is performed from coordinator prose alone.

Optionally inspect completion evidence coverage without changing the latency calculation:

```sh
node docs/tools/queue-summary.mjs --queue coordination/queue.json --as-of 2026-12-27T14:00:00Z --completion-evidence-coverage
```

The flag requires explicit `--as-of` (optional `--since`). It adds `delivery.completion_evidence_coverage`: `window.structured` and `window.legacy` partition the existing known latency samples in the same inclusive window. Separately, `snapshot.valid_structured`, `valid_legacy`, `unknown_structured` and `unknown_legacy` count considered complete task records in the **current queue snapshot**, including valid intervals outside the window. Unknown records cannot be assigned to a window; malformed latest structured rows remain unknown structured even if older legacy evidence exists. Counts are metadata coverage, not attestation, dispatch authority or quota. Without the flag the existing summary is unchanged.

## Dispatch usage ledger helpers (F-199 / F-202)

Optional `docs/tools/claude-usage-shim.mjs` (see [coordination/WORKER.md](../coordination/WORKER.md)) can append **indicative** token lines to a local `FACTORY_USAGE_LEDGER` JSONL file. That ledger is telemetry the worker can write to; it is **not** authoritative billing evidence, and it does not record `subscription_coverage` or `actual_charges`.

`docs/tools/dispatch-usage-queue.mjs` aggregates **all** ledger lines for an explicit `--task` and `--role` whose `ended_at` (or `started_at` when `ended_at` is missing) falls in an inclusive UTC `--since` / `--until` window. Use a window that covers the **full** dispatch or queue attempt, including multiple headless invocations in one turn. Output is labeled `indicative: true` and sums token fields only when every matched record has a valid value for that field.

For **Factory runtime bridge** jobs, prefer [`docs/tools/runtime-usage-queue.mjs`](tools/runtime-usage-queue.mjs) on the private `cli-result.json` from a verified run instead of the dispatch ledger.

```sh
node docs/tools/dispatch-usage-queue.mjs --self-test
node docs/tools/dispatch-usage-queue.mjs --ledger /absolute/local/ledger.jsonl \
  --task F-202 --role I --since 2026-12-27T18:00:00Z --until 2026-12-27T19:00:00Z
```

Inspect bounded JSON locally before copying fields into a queue submission. Missing usage in the queue remains unknown, not zero.

### Ledger summary per task and role (F-217)

`docs/tools/usage-report.mjs` reads a ledger and prints JSON without changing it: for each task and role the sessions, turns, input, output, cache read and cache write tokens, and errors. One ledger line counts as one session, so repeated invocations that share a `session_id` count separately.

```sh
node docs/tools/usage-report.mjs --self-test
node docs/tools/usage-report.mjs --ledger /absolute/local/ledger.jsonl
node docs/tools/usage-report.mjs --ledger /absolute/local/ledger.jsonl --split 2026-12-27T18:00:00Z
```

- Each value is `{total, known_sum, missing}`. `total` is `null` (unknown) if any session in the group lacks the value; `known_sum` covers only the sessions that have it.
- `roles` (also inside each `--split` side) adds per role `cache_read_share`, which is `cache_read / (input + cache_read + cache_write)` as in the run efficiency report, and `per_turn` averages for the four token fields. Each is `{value, sessions}`: a ratio of sums over only the `sessions` that have every field used (all three token fields for the share; the token field and turns for an average). `value` is `null` if there are none or the denominator is zero. Compare `sessions` with the role's session count to see coverage.
- Lines without a valid task id are listed as `unattributed`; a missing or unrecognized role is `unknown`.
- A session is an error if `is_error` is true or `exit_status` is nonzero. It is known not to be one only if both report success.
- Lines that are not JSON records with `schema: 1` are counted in `malformed_lines` and skipped.
- `--split` takes an ISO time with `Z` or an offset. `before` holds sessions that started earlier, `after` the rest (`ended_at` is used if `started_at` is missing), each with session counts, per-role totals and per-session means. Sessions with neither time are counted in `sessions_without_time`. The two sides may contain different tasks, so a difference does not show what caused it.
- `--weights input=N,output=N,cache_write=N,cache_read=N` adds `weighted`, with `overall` and per-role (`roles`) results over the whole ledger (not per `--split` side). The caller supplies all four weights as non-negative decimals, for example relative token prices; there are no built-in prices or defaults, and without the flag the output is unchanged. `share` is each field's weight times its token sum, divided by the total over the four fields, so it is an estimate under those weights, not billed cost. Only sessions with all four counts are used (`sessions`); the rest are `excluded_sessions`. `mean_turns` is per session with a known turn count and has its own counts. A share is `null` if no session qualifies or the weighted total is zero.

## Outcome cost (F-230)

`docs/tools/outcome-cost.mjs` joins a usage ledger with a hydrated queue file and prints ids and numbers as JSON. It changes neither file and makes no model calls.

```sh
node docs/tools/outcome-cost.mjs --self-test
node docs/tools/queue-archive.mjs hydrate /absolute/local/queue-full.json
node docs/tools/outcome-cost.mjs --ledger /absolute/local/ledger.jsonl --queue /absolute/local/queue-full.json
node docs/tools/outcome-cost.mjs --ledger /absolute/local/ledger.jsonl --queue /absolute/local/queue-full.json --split 2026-12-27T18:00:00Z
```

- A task is completed (accepted) if its status is `complete` or `promoted`. Other tasks with a session or recorded work are unfinished.
- `I` and `R` hold the four token fields for implementer and reviewer. Every ledger session of the task counts, including failed, rework and promotion sessions.
- `total` is `null` (unknown) if anything is missing; `known_sum` covers only what was reported. `missing` counts sessions without the value plus `unrecorded_sessions`.
- An unrecorded session is an attempt, review, block, model-run promotion or active claim in the queue with no ledger session of that role at an overlapping time. A completed task with no session for a role also counts one. Script promotions need none. A session without a role makes both totals of its task unknown.
- `per_task` is the mean over only the `tasks` with a known total. Compare it with `tasks` in the group: the covered tasks may not be representative. Tasks older than the ledger are unknown, and those with no session at all are listed in `completed_without_sessions`.
- `first_review` covers all reviewed tasks, finished or not. `rate` is `null` if any first verdict is unrecognized. `attempts` counts submitted candidates.
- Sessions with no task id, or an id not in the queue, are counted under `ledger` and are in no total.
- `--split` places each whole task by its earliest session or claim time, so later rework stays on the side where the task started.

The ledger is worker-writable and the overlap rule cannot detect a failed session that left neither a ledger line nor a queue record, so a total may still be too low. It is not billing or quota evidence.

## Session profile (F-226)

`docs/tools/session-profile.mjs` reads Claude Code session JSONL files without changing them and prints JSON showing what fills each session. It makes no model calls.

```sh
node docs/tools/session-profile.mjs --self-test
node docs/tools/session-profile.mjs /path/to/session.jsonl [more.jsonl ...]
```

Sessions are numbered in argument order. Each has `main` and one `sidechains` entry per subagent, with first-call tokens, turns, token totals, tool calls, input and result characters by tool, and the five largest results by tool name and size. It does not print message, command or file contents or paths.

- A turn is one assistant message id; usage is counted once per id. Locally generated `<synthetic>` messages are counted separately.
- `null` means unknown, never zero. A tool's `result_chars` is `null` if any result size is unknown; `known_result_chars` covers the rest. `main` is `null` if no main-chain response was found.
- `reread_chars_estimate` is result characters times later turns in the same chain, up to a compaction. It is an estimate in characters, not tokens or cost.
- Input characters are the length of the tool input as JSON.
- `bash_categories` gives calls and result characters for Bash calls in the fixed categories `task_brief` (`coordination/work.mjs brief`), `diff` (`git diff`, `diff`), `file_read` (`cat`, `head`, `tail`, `nl`, `sed -n`), `search` (`grep`, `rg`, `find`, `git grep`), `test_run` (`node --test`, `--self-test`, `npm test`), `git_show` (`git show`), `git_log` (`git log`), `git_status` (`git status`), `git_commit_push` (`git commit`, `git push`), `git_other` (any other `git`) and `other` (anything unrecognized). No command text is printed. As above, `result_chars` is `null` if any result size in the category is unknown.
- A compound call (`&&`, `||`, `;`, `|` or newline) counts once, under its first command after `cd`, `echo`, `printf`, `pwd`, `export`, `set` and `git add`; its whole result goes to that category. So `git add -A && git commit && git push` is `git_commit_push`, `git status && git commit` is `git_status`, and a call with only `git add` and skipped commands is `git_other`. This lexical guess does not look inside scripts, aliases or wrappers.
- F-239 hypothesis: a few categories (diffs, file reads, task briefs) make up most Bash result characters in worker sessions. Metric: `bash_categories` result characters per session. Not measured: no real worker session was profiled for this change (only synthetic self-test records), so the hypothesis is untested, and tokens, cost and quality effects are unknown.
- F-242 splits the former `git` category and moves `git show` out of `diff`, so `diff` and `git` figures from earlier reports are not comparable. Not measured: no real session was profiled with the new categories (synthetic self-test records only).
- Record types other than `user` and `assistant`, including unrecognized ones, are counted in `other_record_types`; unparseable lines in `malformed_lines`.
- System prompt, tool schemas and attachments are not broken down. Subagent transcripts stored in separate files are profiled only if you pass them.

## Context-relevance fixture

Promoted `docs/tools/context-relevance-fixture.mjs` is a research-only support utility. It makes no model calls and is not a promotion oracle.

```sh
node docs/tools/context-relevance-fixture.mjs --self-test
node docs/tools/context-relevance-fixture.mjs
```

See [docs/context-relevance-fixture.md](context-relevance-fixture.md).

## Poll launcher

Promoted `coordination/poll.mjs` can read `coordination/queue.json` when that file is larger than 1 MiB. Completed tasks are archived to keep the queue small; see [the queue size rules](../coordination/README.md). A deterministic queue check that finds no eligible task still returns without invoking a model.

```sh
node coordination/poll.mjs --self-test
```

See [coordination/WORKER.md](../coordination/WORKER.md).

## Self-test prerequisites

The self-tests below run synthetic client scripts. Each exits nonzero and names what is missing, without running its assertions, when a prerequisite is absent. That result means "not run", not "passed".

```sh
node docs/tools/claude-usage-shim.mjs --self-test
node docs/tools/paired-context-pilot-launch.mjs --self-test
node docs/tools/runtime-job-bridge.mjs --self-test
```

All three need a writable `TMPDIR` that is not mounted `noexec`. `paired-context-pilot-launch` also needs `git` and a Factory checkout owned by the current uid (and, as before, a clean one). A read-only checkout and no network are fine.
