# Context as a productivity system

Factory narrows attention, not authority. Keep minimal mode as the permanent control; enable additional capabilities only if they help.

## Profiles

| Profile | Behavior |
|---|---|
| minimal | Native agent discovery, no task-specific hints or Factory context tools. |
| graph | Hints of up to 12 tracked paths, with no model calls: full tracked paths named in the prompt rank first, keeping their one-hop import neighbors as candidates; prompts with no recognized tracked path keep lexical path ranking. |
| focused | Up to five matched seeds (by default) and direct import neighbors, capped at the configured focus limit (default eight). |
| tools | Scoped-first deterministic context operations and a per-run expandable working set. |
| projected | Separate materialized cognitive workspace; irrelevant files absent from routine native discovery. Full candidate stays intact. |

The tools profile works through a shared command-line interface with every native adapter; Pi also receives a registered factory_context tool. Claude and Cursor can use the CLI through their ordinary shell tools. Native tool access is unchanged. Provider integration requires local smoke testing.

Graph hints and focus seeds are matched against tracked file paths without model calls. In graph hints, full tracked paths named in the prompt as whole tokens rank first. Those path spans are removed before the remaining words are scored, so a named path's directory and extension do not by themselves pull in other files. One-hop import neighbors of the named files are kept as candidates. Prompts with no recognized tracked path keep the previous lexical ranking. In that lexical ranking, whole-word matches rank first, as before: a lowercased prompt word of at least three letters, digits or underscores equals a whole piece of the path. Paths with no whole-word match can then match on compound identifier parts, split in both the prompt and the path at camelCase, PascalCase and acronym boundaries, underscores and other punctuation. For example, the prompt `retry the payment` can reach `PaymentRetry.ts`, and `http server` can reach `HTTPServer.ts`. Each matched word adds `log((N+1)/df)` to a path's score, where `N` is the number of indexed paths and `df` the number containing that word, so words shared by many files count for less; there is no stop-word list. Parts shorter than three characters are ignored, and there is no stemming or splitting of all-lowercase run-together words. The graph profile lists at most 12 hinted paths. The focused, tools and projected profiles choose their seeds from a focus plan: full paths named in the prompt come first, followed by matched paths, up to five seeds by default, within the same file limit. When the prompt names a full path, compound matching is off for that plan.

## Commands

Inside a tools or projected run, the assembled prompt contains the absolute executable path for context-cli.mjs. The FACTORY_CONTEXT_SESSION environment identifies the current session. For concision, examples below use CTX as shorthand for that full node command; it is not a preinstalled shell alias.

```sh
CTX focus
CTX files payment
CTX search idempotency
CTX search idempotency --all
CTX search idempotency --path src/payment.ts
CTX symbols PaymentService --all
CTX symbol PaymentService --path src/payment.ts --all
CTX outline src/payment.ts
CTX tests src/payment.ts
CTX refs PaymentService --all
CTX read src/payment.ts --start 10 --lines 60
CTX read src/payment.ts --start 10 --lines 1 --column 3001
CTX neighbors src/payment.ts --depth 2
CTX expand src/payment.ts --depth 2
CTX expand src/billing
CTX expand '*'
CTX check
CTX check-log LOG_ID --start 1
CTX evidence payment
CTX remember src/payment.ts "Payment retry uses an idempotency key" --kind invariant
CTX link CLAIM_ID_1 supports CLAIM_ID_2
CTX links CLAIM_ID_2
```

For Pi, the same operations use factory_context with action and named arguments (all:true, path, query, depth, limit, start, lines, column, direction, statement, backend). No mandatory sequence. Direct reads work outside focus. Expand adds files or directories plus optional graph neighbors, or * for the entire repository. With no matched focus, tools mode searches the whole repository; projected mode stays narrow until an explicit expansion or all-scope query. Results are bounded and labeled when truncated. Live search includes tracked and unignored untracked files; ignored dependencies, binary files and files larger than 512 KiB are skipped. Native tools are available for larger reads or other formats.

`outline PATH` lists declarations in one file with line numbers, so a caller can `read` only the ranges it needs. It accepts the same files as `read`, inside or outside the focus, and reports the answering `backend`: `universal-ctags` or `declaration-regex` (the fallback, limited to common code extensions). In JavaScript and TypeScript files it omits function-local declarations by default, for either backend, and reports `omittedLocals` and `localsNote`; `symbols` and `read` still show them, and the `locals` argument of the context operation keeps them (the CLI has no flag for it). For other file types `localsNote` says they are not filtered. `end` is present only when Ctags reports it. The list is bounded by `--limit` (default 30, at most 100) and 16000 bytes, and labeled `truncated`. When nothing is recognized the result is `known:false`, which does not show that the file has no declarations. `node docs/tools/outline-check.mjs` compares response bytes with reading a whole fixture file; bytes are not tokens, and the effect on agent behavior or cost is not measured.

Search and refs return one match per matching line, located at its first match. Every eligible file is scanned. When matching lines exceed the limit, files take turns one hit at a time, starting with one file from each top-level directory (root files count as one) and then the next from each, in path order; returned hits are listed by path and line. A single matching file therefore returns hits up to the limit, and as many files as the limit allows are represented. `matchingFiles` counts files with a hit. A truncated result lists, in the same turn order, up to `limit` files with `omitted` hits each, the total `omittedHits`, and `unlistedOmittedFiles` for files left off that list. `--path FILE|DIR` searches only there, inside or outside the focus, and reports scope `path`; for one file it returns its first hits up to the limit. `node docs/tools/search-spread.mjs` compares file coverage and response bytes with first-hits-in-path-order. A line of up to 300 UTF-16 code units is returned whole in `text`. A longer line returns a snippet of at most 300 units, centered on the first match where the line edges allow; it can be a unit or two shorter so that a surrogate pair is not split, and a match longer than 300 units is cut off. `matchStart` is the match position in the original line and `matchOffset` is its position within `text`. `snippetStart` and `snippetEnd` bound the snippet in the original line, `clipped` reports whether any of the line was left out, and `units` is `utf16-code-units`. All offsets are 0-based UTF-16 code units, not bytes or visible characters.

Read returns the first 1000 UTF-16 code units of each line when `column` is omitted, with `clipped` reporting whether the line was longer. It accepts an optional 1-based integer `column` (1 to 1000000), which applies to every line in the requested range, so read one line when targeting a position in it. For a line over 1000 units, `text` is then a bounded window of at most 1000 units containing that column, centered on it where the line edges allow; it can be a unit or two shorter so that a surrogate pair is not split. A shorter line is returned whole. Each line also reports `textStart` and `textEnd` (the bounds of `text` in the original line), `lineLength` (the original length), `columnOffset` (the column's position within `text`) and `units` (`utf16-code-units`). These values are 0-based offsets or lengths in UTF-16 code units. A column past the end of a line yields that line's last window and a null `columnOffset`. A search result's `matchStart` is 0-based, so pass `matchStart + 1` as `column` to read around that match.

## Response encoding

The CLI and the Pi `factory_context` tool print one JSON object per call. Its `matches`, `lines` and `omitted` lists, including those inside `excerpt`, are written as `{"fields":[...],"each":{...},"rows":[[...]]}` when that is shorter than a list of records. Each row holds the values of `fields` in order. `each` holds the values shared by every record, and is left out when there are none. A row with one element more than `fields` ends in an object holding the keys only some records have; a key that is absent there is absent from the record, not zero or null. So every field described above is still present. For example, `{"fields":["line","text"],"each":{"clipped":false},"rows":[[1,"a"],[2,"b"]]}` is two lines, both with `clipped: false`. `expandResult` in `src/context.mjs` restores the records. `outline` and `check` output is not encoded, and `invokeContext` still returns records.

`node docs/tools/context-bytes.mjs` runs the context operations on a fixed embedded fixture, checks that each encoded response restores to the original result, and reports bytes before and after per operation (`--self-test` also requires read and search to shrink by at least 25%). `check` is not measured. Symbol operations use `backend=regex`. These are fixture bytes, not tokens; whether models read the encoding as well, and any effect on cost or task success, are not measured.

## Index backends and evidence

The graph is a pinned initial checkout snapshot heuristic of relative JavaScript/TypeScript imports; it is not a semantic call graph or a security boundary and will not reflect edits during a run. Native reads remain available. Search and read inspect live files. Symbol declarations use Universal Ctags JSON if installed, with a labeled regex fallback (or backend=regex to force it). Install on macOS with brew install universal-ctags; mise run doctor checks availability. Ctags JSON is optional; no npm package is required. References are lexical identifier matches, not resolved usages. Exact-name symbol inspection returns a bounded source excerpt or ambiguous candidates; Ctags extent is used when available. Related-test discovery combines graph proximity and matching test basenames, not actual coverage. Results label their provenance.

`symbols` and `symbol` results carry `backend`: `universal-ctags` or `declaration-regex`, whichever answered. It can differ from the requested backend, because a missing Ctags, a non-zero exit or unreadable output falls back to the regex. In JavaScript and TypeScript files the regex fallback also finds class and object-literal methods that have a body, including `get`/`set`, `static`, `async`, `#private` and multi-line signatures, by tracking braces after blanking comments and strings. It is a heuristic, not a parser: it does not list arrow-function properties, computed or quoted names, or bodiless signatures, and unusual TypeScript types or JSX can mislead it. Other languages get the line patterns only.

`docs/tools/symbol-recall.mjs` measures both backends on a small fixture embedded in the script (functions, classes, class and object methods, control statements and calls that must not match, and a method that shares its name with a local). It makes no model calls and reports found and total per kind, and `falsePositives`: returned name and line pairs that are not declarations listed by the fixture. A found symbol matches name and line. The collision row also lists in `returned` each line the backend returned for the shared name, with `isMethod` saying whether that line is the method, because equal counts can come from different declarations; an empty list means the backend ran and returned no such line. When Ctags is absent or fails, its entry says it is unavailable and has no counts. The fixture is a small smoke measure, not a recall estimate for any repository. `--self-test` runs stand-in Ctags commands as links in the temp directory to the script itself, so a `noexec` temp directory works; the script needs its executable bit and `node` on `PATH`.

```sh
node docs/tools/symbol-recall.mjs --self-test
node docs/tools/symbol-recall.mjs
```

A related-test result (`CTX tests`) reports `truncated: true` when either of two flags is set. `neighborhoodTruncated` means the import neighborhood is incomplete: the traversal within the requested depth reached its cap of 100 neighbors with more still to visit, so tests past the cap were not ranked by import proximity (a matching basename can still list them). `limitTruncated` means more candidates were ranked than the result limit (default 30) and the list was clipped. The flags are independent, so both can be true. Raising the limit (at most 100) can clear `limitTruncated` but does not widen the neighborhood. A false `truncated` does not mean every relevant test was found.

An extensionless relative import resolves to the first Git-tracked path that matches, in this order: the exact path; then the path plus `.js`, `.mjs`, `.ts`, `.jsx`, `.tsx`, `.cjs`, `.cts` or `.mts`; then a directory index, tried as `index.js`, `index.ts`, `index.mjs`, `index.jsx`, `index.tsx`, `index.cjs`, `index.cts`, `index.mts`. An exact path therefore wins over any added extension, a file wins over a directory index, and `.js`, `.mjs` and `.ts` files keep precedence over the other extensions. Graph nodes omit missing files, non-regular files including symlinks, and files larger than 256000 bytes. A relative-import edge is emitted only when both the importing file and the resolved target are eligible graph nodes. If the preferred tracked target is omitted, that import does not fall through to a lower-priority extension or index. This is a regex heuristic (edges are labeled `regex-heuristic`), not compiler-accurate module resolution: it does not read `tsconfig.json` path aliases or `package.json` entry points.

Knowledge records are stored in a local per-source-repository SQLite database keyed by the canonical checkout path. Each claim cites a file, its content SHA-256, base revision, originating run and date. Claims have a kind (finding, decision, invariant, constraint, observation); repeated identical claims deduplicate. Directed links (supports, contradicts, supersedes, depends_on, related_to) form an explicit lightweight knowledge graph. Relationships remain proposed. Links do not promote or validate claims. Evidence lookup marks the source unchanged or stale/missing by comparing live content, including candidate edits. An unchanged source does not establish that a claim is true: all records remain proposed, not automatically verified. Claims from rejected candidates may persist but retain their source digest and run attribution. Do not use them as an acceptance oracle.

## Measurements

Every context operation emits a context.tool event with parameters, scope, duration, bounded response bytes (`resultBytes`, the unencoded result), the bytes actually printed by the CLI or Pi tool (`emittedBytes`, absent for direct `invokeContext` calls and failures, meaning not recorded), result count and error/truncation information. Events written by `src/context.mjs` also record `backend`, copied from the result: it is null for operations without a symbol backend and for failed calls, and is never inferred from the request. `check` events come from `src/context-check.mjs` and have no `backend` field, which means not applicable. The dashboard Context activity tab shows the initial focus and aggregate calls, expansions, query time and bytes. Benchmark reports capture these metrics plus assembled prompt bytes. This measures Factory tool activity, not all native reads or internal provider tokens. Unknown native activity is not zero. Compare end-to-end verified success, latency and cost, not simply how many graph calls were made.

## Information exposure as an experimental axis

Trust and attention are separate. A trusted agent may benefit from genuinely narrower discovery and retrieved context, not just a shorter opening prompt. Minimize unnecessary information access subject to reliable task completion. Do not assume that prompting an agent to ignore unrelated files is sufficient, or that unrestricted discovery is always optimal.

Evaluate progressively stronger focus treatments, independently of solver choice:

| Treatment | Default discovery and retrieval | Expansion |
|---|---|---|
| Unrestricted control | Ordinary native tools | Already broad |
| Hints | Ordinary tools, suggested seeds | Already broad |
| Scoped-first | Search/list/reference tools default to the working set; compact results | Explicit all-repository search or direct read |
| Focused view | Optional solver-visible file/catalog projection; unrelated files absent from routine discovery | Materialize or reveal requested paths/subtrees on demand |

The focused view is implemented as the experimental projected profile. It is an attention boundary, not a security guarantee. Keep a complete baseline and verification checkout, and do not remove dependencies from the build/test environment merely to reduce model-visible information. The tools profile offers a logical projection; projected uses a separate regular-file directory. The native agent starts inside that directory. It has no Git metadata or dependency install; use the context check operation for full-candidate feedback. Direct reads and all-scope searches do not materialize files; expand explicitly before editing. Root AGENTS.md and CLAUDE.md are included if present in addition to the focus cap. New and deleted materialized files synchronize to the candidate, ignored new files are skipped, and conflicting changes fail rather than overwrite. Symlinks and submodules are not supported in the projected view. This is not a sandbox. Preserve a clean unrestricted control and use the same oracle for every treatment.

Prefer short, precise symbol/range results to entire files, search hits with bounded previews to raw output, and deterministic filtering of repeated or irrelevant logs. Preserve full evidence as artifacts retrievable on demand. Mandatory invariants and relevant contracts must survive narrowing. Allow one-step widening without approval, restarting the agent, or an extra supervisor model call. The model can choose broad context when the task calls for it; log the choice and expansion cost. Do not make a mandatory justification prompt a prerequisite to reading.

For delegation, start children with the objective, relevant interfaces and invariants, a small working set, and expected artifact, not the parent's complete transcript. Give read and search tools the same inexpensive expansion path. Use independent integration checks to catch cross-boundary omissions.

Evaluate on local and nonlocal tasks: held-out verified success rate, total cost per correct outcome, observed unique and repeated file reads, retrieved bytes/tokens (actual tokens when available), scope expansions, unnecessary context, and latency. Include misleading seeds and dependencies outside the initial scope. Report missing native telemetry as unknown. Adopt stronger narrowing only if it improves efficiency without a meaningful correctness regression; relax or retire it when a model or task class performs better unrestricted.

Promoted `docs/tools/context-relevance-fixture.mjs` is a research-only support utility. It makes no model calls and is not a promotion oracle.

```sh
node docs/tools/context-relevance-fixture.mjs --self-test
node docs/tools/context-relevance-fixture.mjs
```

See [docs/context-relevance-fixture.md](context-relevance-fixture.md).

## Focus hint offline evaluation

`node docs/tools/focus-eval.mjs` (check: `--self-test`) replays completed code tasks from `coordination/archive/tasks`. It indexes each recorded base in a temporary clone, gives the current `focusPlan` (defaults: 5 seeds, 8 files) and `contextHint` (default 12) the task title and acceptance text, and compares their files with the changed files that existed at base. No model calls.

Measured before word weighting and the five-seed default, on the archive at `5e554a1`: 121 tasks evaluated, 20 skipped because no changed file existed at base. Values are per-task means.

| Tasks | Count | focusPlan recall / precision | contextHint recall / precision |
|---|---|---|---|
| All | 121 | 0.544 / 0.166 | 0.802 / 0.083 |
| Text names at least one target path | 68 | 0.674 / 0.209 | 0.983 / 0.088 |
| Text names no target path | 53 | 0.377 / 0.110 | 0.569 / 0.076 |

The first subset is easier by construction: task text often names its allowed files. The two hints have different file caps, so the columns are not an equal-budget comparison. "Changed" is what the candidate recorded, not every file needed to read, so low precision does not show that the other files were useless. Archived title and acceptance text may differ from what the worker first saw. This does not measure task success, cost, tokens, agent behavior or the effect of giving a hint.

### Word weighting and seed count (F-221)

Archive at `3f301a4`: 127 tasks evaluated, 20 skipped because no changed file existed at base. Both hints were capped at 8 files, which needs a local copy of the tool that passes `contextHint(graph, prompt, 8)`. The rule was chosen on tasks up to F-197; later tasks were run once afterwards as held-out. Values are per-task mean recall, before → after.

| Tasks | Text names a target | Count | focusPlan | contextHint |
|---|---|---|---|---|
| Up to F-197 | yes | 65 | 0.667 → 0.851 | 0.982 → 0.990 |
| Up to F-197 | no | 40 | 0.494 → 0.798 | 0.623 → 0.704 |
| Held-out | yes | 3 | 0.833 → 0.833 | 0.833 → 0.833 |
| Held-out | no | 19 | 0.039 → 0.118 | 0.132 → 0.211 |

No task lost focusPlan recall. Two lost contextHint recall: F-028 (0.75 → 0) and F-212 (0.5 → 0). The focus plan now lists more files within the limit (mean 4.46 → 6.82), so focused, tools and projected runs start with a larger working set, and its mean precision over all tasks fell from 0.159 to 0.137. At the graph profile's 12-file cap, mean contextHint recall over all tasks went from 0.774 to 0.823; per-task changes at that cap were not checked. Held-out recall stays low. Effects on task success, tokens, cost and agent behavior are not measured.

## Running the experiment

Choose **Projected workspace** in the dashboard or pass `--context projected --focus-limit 3` to the run CLI. Benchmark variants accept `focusLimit` (1–100; default 8). Use the context toolkit to expand, run configured checks, and retrieve bounded diagnostic output. Full emitted check output is stored locally and can be retrieved by log ID. Final acceptance independently reapplies and verifies the candidate patch in a fresh full checkout. `expand '*'` reveals all supported regular files, not Git metadata or ignored dependencies. Concurrent projection operations may require a retry; interrupted workspaces are not automatically resumed.

When a configured check fails and its stdout has TAP `not ok` lines, `check` returns the first failing tests with their diagnostics in `tail`, at most 4096 bytes of JSON, with `selection: "tap-failures"` and `omittedFailures`. TODO, SKIP and parents that only report subtests are left out. A failed check without such lines keeps a short end of its output beside them; when no failed check has them, `tail` is the last 12 lines as before. Other reporters, including `spec`, get the last lines. Comment lines printed outside a test's diagnostic block are not selected, and reruns can repeat a failure; use `check-log` for those. `node docs/tools/check-tail.mjs --self-test` compares both selections on recorded output. It does not measure agent behavior, tokens or cost.

Projection does not yet provide arbitrary full-workspace shell execution, automatic context eviction, or fresh child-agent delegation. Native clients that require Git metadata may not work in projected mode; use the tools profile instead. Provider integration remains to be tested locally. The demo is a plumbing test, not evidence of model performance.

## Next experiments

1. Compare minimal, focused, tools and projected profiles on real tasks, including tasks with misleading locality and nonlocal invariants. Retire techniques that do not improve verified outcomes.
2. Integrate commit-keyed persistent SCIP or CodeGraph indexes, exact symbol IDs and references, test relationships, and incremental refresh. Current Ctags runs on demand, not a persistent semantic index.
3. Add task-to-evidence links and independently verified knowledge promotion; maintain source-digest invalidation.
4. Provide a bounded delegation primitive with fresh sessions, optional child working sets, disjoint candidate patches and artifact handoffs. Keep expansion instant and optional.
5. Normalize native tool events and measure context actually consumed where observable. Do not introduce mandatory workflow or read denial.
