# One-shot Factory runtime bridge

The bridge accepts a bounded descriptor from a public-safe inbox and executes an explicitly approved local recipe through Factory's existing CLI. Fetching inbox files and publishing receipts remain the responsibility of the dispatch operator or worker. The script performs neither network polling nor GitHub writes. Idle operation uses no inference.

## Inputs

Call `node docs/tools/runtime-job-bridge.mjs DESCRIPTOR PRIVATE_REGISTRY PRIVATE_STATE_DIR`. Create the local registry with mode `0600` and the state directory with mode `0700`, outside the Factory checkout and target checkout. The registry stays on the execution host. Its local approval binds the exact descriptor bytes, so GitHub authors, branch names, and the ability to read a public repository cannot authorize execution.

A descriptor has exactly these fields:

```json
{
  "version": 1,
  "id": "first-answer-check",
  "project": "example",
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "recipe": "check-answer",
  "context": "minimal",
  "timeout": 30,
  "adapter": "mock",
  "expiresAt": "2027-01-01T00:00:00.000Z"
}
```

Use the actual target commit and a future UTC expiration in the illustrated millisecond format. Use a new lowercase job ID for a genuinely new authorized request. The only published inputs are approved public-safe aliases, target pins, and execution settings. The prompt is a recipe field on the local host.

The private registry maps job IDs to `{ "sha256": "<exact descriptor SHA-256>", "cancelled": false }` in its `jobs` object. Its `projects` object maps each project alias to `repo`, `config`, `configSha256`, and `recipes`. The repo and config are absolute local paths. Supply the SHA-256 of the approved config bytes. The recipe alias maps to `prompt`, `adapter`, `context`, and `maxTimeout` in seconds. The user controls these settings directly. Do not let inbox content generate registry approvals automatically.

## Select from an exact local inbox pin

The optional [inbox selector](tools/runtime-inbox-select.mjs) reads only the designated `coordination/runtime/inbox/` tree of an exact locally available Factory commit. The operator obtains the commit separately and checks it out in a dedicated clean Factory checkout with no configured Git filters (including inherited config) or submodules. Do not select against a moving branch, untracked changes, replacement objects, or a partial checkout that needs network fetches. The Factory pin is distinct from the target commit in the descriptor.

The following is an operator command template, not an automatic dispatcher. Set `FACTORY_TREE` to the trusted checkout root, `PIN` to its full 40-character commit SHA, and `PRIVATE_REGISTRY` and `PRIVATE_STATE_DIR` to the same private local registry and state used by the bridge. Run from the pinned Factory root:

```sh
node docs/tools/runtime-inbox-select.mjs "$FACTORY_TREE" "$PIN" "$PRIVATE_REGISTRY" "$PRIVATE_STATE_DIR"
```

Only `selected` with category `locally_approved` is a selection; check that the reported `pin` equals the expected pin. `idle` (exit 0) means there is no eligible job; `rejected` (nonzero) means stop and inspect the category locally. The selector validates the bounded inbox, skips cancelled/unapproved/reserved IDs, and selects at most one eligible ID in deterministic order. It does not infer approval, reserve a job, launch a solver, or publish anything.

For a selected job, inspect `jobId`, `blobSha` and `descriptorSha256`. Explicitly set `BLOB_SHA` and `DESCRIPTOR_SHA256` to those exact reported values (not a filename or shell expression). Set `DESCRIPTOR` to a new private local file path outside both checkouts, under an operator-owned mode-0700 directory. In a separate shell step, recover the immutable object and verify the hash of its **raw bytes** before any execution:

```sh
(
  set -euC
  umask 077
  node -e 'if (!/^[a-f0-9]{40}$/.test(process.argv[1]) || !/^[a-f0-9]{64}$/.test(process.argv[2])) process.exit(1)' -- "$BLOB_SHA" "$DESCRIPTOR_SHA256"
  GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 git -C "$FACTORY_TREE" \
    -c protocol.allow=never -c protocol.file.allow=never -c protocol.ssh.allow=never \
    -c protocol.http.allow=never -c protocol.https.allow=never -c protocol.ext.allow=never \
    cat-file blob "$BLOB_SHA" > "$DESCRIPTOR"
  node -e 'const b=require("node:fs").readFileSync(process.argv[1]); if (b.length<1 || b.length>8192 || require("node:crypto").createHash("sha256").update(b).digest("hex")!==process.argv[2]) process.exit(1)' -- "$DESCRIPTOR" "$DESCRIPTOR_SHA256"
)
```

If retrieval or verification fails, discard the file and stop; do not execute it. Do not use `eval`, source descriptor contents, or rewrite the JSON (including line endings) before execution. Confirm the selected job ID matches the local approval. Selection and retrieval are advisory, not authorization to execute. For an expressly approved job, a separate operator action may invoke the bridge command under Inputs with the exact verified file; the bridge independently rechecks local approval, expiry, target/config pins and execution constraints.

## Execution and receipts

The bridge requires a clean local target checkout at the requested commit. It copies the pinned target into private per-job state and uses the approved config with the existing Factory verifier. The kernel restricts mock inference to its built-in `demo` fixture. The mock route checks descriptor authorization, the target pin and config pin, then runs `demo` with private data. The `verified_mock_patch` category applies only to the built-in fixture. A real target patch requires the separately gated Claude route.

The Claude route requires Darwin, `FACTORY_EXECUTION_HOST=owner_laptop`, explicit native trust via `FACTORY_TRUST_NATIVE=1`, and `FACTORY_CLAUDE_PLAN_ONLY=1` after the owner confirms extra paid usage is disabled. Only an approved Claude recipe can reach official wrapper preflight. The bridge uses a private executable copy of the existing subscription wrapper, Sonnet, and no API fallback.

Git subprocesses use a minimal environment (`PATH`, `HOME`, `TMPDIR`, `LANG`). Wrapper preflight and Factory CLI spawns use a separate minimal child environment that also forwards non-credential identity/locale variables when present in the operator process (at minimum `USER`), never `ANTHROPIC_*` or `CLAUDE_CODE_*` override keys. Run `node docs/tools/runtime-job-bridge.mjs --self-test` for deterministic regression coverage with a synthetic `claude` binary.

The cloud implementation validates the mock route and rejection of Claude on Linux. One owner-laptop Claude job has since produced an independently reviewed `verified_patch` (see [Verified self-host milestone](#verified-self-host-milestone-and-remaining-handoff-gates)). That result covers its own pins only; verify subscription preflight and runtime again for each new job.

### Zero-inference baseline gate before a native job

Before invoking the bridge (and therefore before reservation or solver inference), the operator must run the exact approved frozen checks on a clean disposable checkout of the pinned target, with the original config hash. For Factory self-hosting, the [project config](../.factory/project.json) defines `baseline-tests` as `node --test` in `factory-verify:node24.11.0-age1.2.1` with a 120-second timeout. Build that local image first with `mise run verify-image` (recipe: [`.factory/verify.Dockerfile`](../.factory/verify.Dockerfile)). Use the pinned kernel's [`verifyChecks`](../src/kernel.mjs) directly, or reproduce its exact Docker arguments, timeout and cleanup. Verify the same already-local image identity and platform for the preflight and subsequent check (a mutable tag alone is insufficient): no pull, no network, read-only root and source mount, no capabilities or new privileges, uid/gid 65534, the same writable `/tmp` and resource limits. Image presence or host-only tests are not a passing container baseline.

#### Optional F-177 zero-inference diagnostic CLI

Promoted [`docs/tools/self-host-baseline-preflight.mjs`](tools/self-host-baseline-preflight.mjs) is an optional developer diagnostic only. It does not reserve a job, authorize dispatch, replace the verifier, or change runtime enforcement. It requires an explicit trusted-local physical Git checkout whose tracked raw bytes and index match the pinned commit tree, with no arbitrary Git clean/process filters and no excluded untracked or ignored files. The tool checks that `.factory/project.json` and `src/kernel.mjs` are present, that config bytes match the supplied SHA-256, that the stock self-host check shape is unchanged (`baseline-tests`: Docker `factory-verify:node24.11.0-age1.2.1`, `node --test`, 120s timeout), samples Docker image identity before and after the delegated pinned `verifyChecks` call (not immutable attestation), and emits bounded fixed JSON with `diagnostic_only: true`, `dispatch_authorized: false`, `observed_check_passed`, and a single `category` (for example `baseline_passed`, `baseline_failed`, `commit_mismatch`, `config_mismatch`, `image_mismatch`, `target_dirty`, `check_unknown`). It performs no image build, pull, or native solve.

Obtain pins independently on the owner laptop, then substitute operator values for the placeholders below. `TARGET` must be an absolute path to a clean disposable checkout at the pinned commit. `COMMIT` is that checkout's `HEAD` (40 lowercase hex). `CONFIG_SHA256` is the SHA-256 of the committed `.factory/project.json` bytes at that commit. `IMAGE_ID` is the full `docker image inspect --format '{{.Id}}'` value for the already-local `factory-verify:node24.11.0-age1.2.1` image; do not pull or retag as part of the diagnostic.

```sh
node --no-warnings docs/tools/self-host-baseline-preflight.mjs --trusted-local \
  --target "$TARGET" \
  --commit COMMIT \
  --config-sha256 CONFIG_SHA256 \
  --image-id IMAGE_ID
```

Run `node docs/tools/self-host-baseline-preflight.mjs --self-test` for deterministic synthetic and disposable-Git regressions. That self-test uses stubs for Docker and checks; it is not evidence of a live owner-laptop container run.

**Pinned F-176 owner-laptop evidence (not merged to main):** at target commit [`7835dc6390426b6e1092bc89b051200e1f75dc93`](https://github.com/mattl3w1s/factory/commit/7835dc6390426b6e1092bc89b051200e1f75dc93) and config SHA-256 `6eb73adc59260f151f78a22aa28aa72ab9611b3415bfe025db6bc496cea610e2`, an independently measured cached `node:24.11.0-bookworm` image ID `sha256:aa66f8f7cfafa0c7ec53bbe137a8e749c1fe0cc36c69c28a8246bbd49934de5d` reproduced kernel-equivalent Docker `baseline-tests` as **25 passed, 1 failed** (transport self-test: `age-keygen` absent in the image) while host `node --test` was **26/26**. The original trial-2 image identity at job time was **not** independently recoverable. See the [F-176 evidence report](https://github.com/mattl3w1s/factory/blob/b3f2fb2e87a7242cd579503e0de3f0ba4e82d7c6/docs/agent-evidence/F-176.md) on its reviewed candidate branch. That report is actual owner-laptop measurement; the F-177 promoted CLI self-test remains cloud/synthetic validation only.

The [F-158 trial 2 report](https://github.com/mattl3w1s/factory/blob/d2be65339ab5a20e3fcb6cea546c8e94ffd9cbca/docs/agent-evidence/F-158.md) records a failed container baseline (25 passed, one failed transport self-test); [F-173](https://github.com/mattl3w1s/factory/blob/5044b8b21aab001312618414388b55d2f9a0652b/docs/agent-evidence/F-173.md) documents a host-only missing-tool reproduction, not proven container causality. Stop before reservation/inference on any failed check, unknown prerequisite or pin mismatch; retain sanitized image/check identity, pass/fail/skip counts and causal category, keeping raw logs private. Do not supply a substitute config, skip checks, install dependencies during verification, or retry a reserved job ID. Any image, config or oracle remediation needs separate authorization and independent verification; the missing `age` tools were remediated this way in owner-merged [PR #2](https://github.com/mattl3w1s/factory/pull/2). The results in the two paragraphs above are historical and predate that image. A passing preflight or diagnostic `baseline_passed` category is an operator prerequisite, not runtime enforcement, a candidate verification result, or permission to launch a native job.

A job ID is reserved once with an atomic directory creation. A duplicate returns a rejection. If a worker stops before writing a receipt, that ID stays reserved and requires operator inspection. Record cancellation in the private registry before submission by setting `cancelled` to `true` for the exact approved bytes. This one-shot bridge has no mid-run remote cancellation. Inspect private state before authorizing any new ID.

Stdout is a single JSON receipt with status and category, approved job ID when applicable, and a patch digest and opaque artifact locator only after Factory verifies the patch. Keep the CLI output, local inputs, cloned target and patch private. A verified receipt does not merge or publish a patch, and carrying its status to GitHub is a separate explicit publication step.

## Project a terminal receipt for separate publication

Read the stored local receipt at `PRIVATE_STATE_DIR/<jobId>/receipt.json`, not arbitrary stdout or raw CLI logs. The [receipt projection helper](tools/runtime-receipt-public.mjs) requires an explicitly approved public-safe job ID and a publication choice. Set `APPROVED_JOB_ID` to the locally approved ID (the same lowercase alias format as the descriptor), and `RECEIPT` to that job's stored receipt path. For a separately approved status publication, use:

```sh
node docs/tools/runtime-receipt-public.mjs "$RECEIPT" "$APPROVED_JOB_ID" --omit-artifact
```

Artifact digest and opaque locator are excluded by default in this template. Choose `--publish-artifact` instead only if those fields have been explicitly approved for publication. Inspect the bounded JSON before any separate publication action. The helper rejects unexpected fields, mismatched IDs, nonterminal/duplicate/interrupted status, and malformed artifact fields; a nonzero exit is not a publishable receipt. It projects the existing terminal receipt, not a new verification or authorization to publish a patch. Identical input and flags produce stable output for replay without executing the job again. A reserved job with no valid terminal receipt requires local inspection, not a rerun or a fabricated terminal status.

The [local synthetic composition smoke](tools/runtime-bridge-smoke.mjs) can be run as `node docs/tools/runtime-bridge-smoke.mjs`. It uses disposable Git and approval/state fixtures, the built-in mock solver, duplicate/reservation rejection and receipt projection; it makes no live inbox, provider or publication calls. Its evidence does not establish actual owner-Mac Claude/subscription execution, Docker availability, or live GitHub publication. These operator templates and synthetic tests are not themselves evidence that a real job has run; the record of the one reviewed real success follows.

### Optional queue usage mapping after a verified run

After a terminal `verified` or `failed` receipt is written, the operator may map the job's private `cli-result.json` (for example under bundle locator `job:local:<job-id>-private-bundle`) to the queue attempt `usage` shape with [`docs/tools/runtime-usage-queue.mjs`](tools/runtime-usage-queue.mjs). The helper emits canonical token fields, `reported_cost`, default-null billing fields, an F-029 completeness label, and a short explanation. It does not read prompts, patch bodies, or absolute paths from the input file into stdout.

```sh
node docs/tools/runtime-usage-queue.mjs /absolute/local/cli-result.json
node docs/tools/runtime-usage-queue.mjs --self-test
```

Inspect the bounded JSON locally before copying fields into a queue submission. Missing usage in the queue remains unknown, not zero.

## Verified self-host milestone and remaining handoff gates

F-158 attempt 3 (2026-12-27, owner laptop) was the first self-hosted bridge job to reach `verified_patch`. Sources: the [attempt 3 report](https://github.com/mattl3w1s/factory/blob/e6736e04da5ec9bb5b218c2e24bd6f31dbf8726b/docs/agent-evidence/F-158.md) at reviewed commit `e6736e04da5ec9bb5b218c2e24bd6f31dbf8726b` (not merged to `main`) and the independent laptop R review, verdict approve with non-blocking corrections, recorded under `F-158` in [`coordination/queue.json` at `4da09426e8a0351fcaa1448fb2dd60c4398bd10a`](https://github.com/mattl3w1s/factory/blob/4da09426e8a0351fcaa1448fb2dd60c4398bd10a/coordination/queue.json). The figures below are what those records report; private run records stay on the owner laptop and are not tamper-evident attestation.

- **Pins:** Factory and target commit [`26fdae5c27465c1338671391e5394d5f72a64b57`](https://github.com/mattl3w1s/factory/commit/26fdae5c27465c1338671391e5394d5f72a64b57), the merge of [PR #2](https://github.com/mattl3w1s/factory/pull/2), which added `age` 1.2.1 to the `factory-verify:node24.11.0-age1.2.1` baseline image.
- **Result:** one Factory run (`a70fcb33-335b-4ef4-8d98-2e72c37253a5`), job `f158f170trial03`, changing only `docs/queue-summary.md`; patch SHA-256 `993b4a050f7ab7cb65381858129686a6d7368ec3c301340de9c6ad0c89ebba2f`.
- **R checks:** `node --test` passed 26/26 on the host for both the original pin and the patched tree, and 26/26 in offline containers for both clean and patched clones.
- **Model and usage:** R observed `claude-sonnet-5-6` and 14 provider-reported turns (cap 25), with no overage use reported (`isUsingOverage: false`). Actual charges and subscription coverage are unknown; disabled extra usage was operator-confirmed, not observed by R.

Earlier attempts failed and remain part of the record:

| Attempt | Receipt category | Measured cause |
| --- | --- | --- |
| 1 (`f158f170trial01`) | `plan_preflight_failed` | The bridge child environment omitted `USER`; no Factory run or inference. |
| 2 (`f158f170trial02`) | `factory_run_failed` | A real solver run produced a patch, but container `baseline-tests` was 25 passed, 1 failed because the stock Node image lacked `age-keygen` (cause reproduced afterwards by F-176, above). |

**Stock build limitation at the attempt 3 pin (historical, separate from the run result):** the attempt 3 report states that `mise run verify-image`, using the PR #2 recipe at `26fdae5`, failed on that host's Docker 24.0 for `ADD --checksum` until a Dockerfile labs frontend syntax line was added locally. R found that line was the only Dockerfile difference and audited the resulting image, but did not reproduce the stock build failure.

Owner-merged [PR #3](https://github.com/mattl3w1s/factory/pull/3) ([`8987186b7db1b5de2dfe4a2a7b5f99a222b84918`](https://github.com/mattl3w1s/factory/commit/8987186b7db1b5de2dfe4a2a7b5f99a222b84918)) has since replaced `ADD --checksum` with a checksum check in a `RUN` step, so the current recipe does not need that line. PR #3 reports an amd64 build with 26/26 in the container and a failing build on a wrong checksum, plus an arm64 build and `baseline_passed` preflight on the owner Mac. These are PR author claims, not reproduced by R or by this update. The attempt 3 results and its image (`sha256:77ead45956aca4a137c68b0f9c2772c23d24dad6f08553ddf52d3f270548df84`, linux/arm64) belong to the PR #2 recipe; a rebuilt image needs a new baseline preflight.

**R corrections to the report** (the report text was left unchanged): the real release commit is `881813a2eac0342a4990f377e434a15bbe74248a`; five solver Bash calls were denied under `acceptEdits`, so the solver ran no tests and verification came from the Factory verifier; the model and turn count above are observed values, not just the spec; several values labelled as blobs are SHA-256 content hashes, and attempt 2's provider-reported turn count was 9, not 12; the solver session listed six inherited MCP server entries, none invoked.

**Remaining handoff gates:** a `verified_patch` receipt is not publication or promotion. The bridge does not apply, push or merge the patch, and accepting the F-158 report did not promote it. Publishing the patch as a candidate is a separate step. Promotion then needs a fresh independent R review of the exact candidate, C authorization, and R's integration checks on current `main` with a non-force push, as set out in [the dispatch contract](../coordination/README.md). Protected-path changes are outside that workflow. The attempt 3 patch has since gone through that separate path as F-170 and is on `main` as [`6d8f31ef19cdd449223919f6941c9a6070a9aea2`](https://github.com/mattl3w1s/factory/commit/6d8f31ef19cdd449223919f6941c9a6070a9aea2) (`docs/queue-summary.md` only). A further bridge job needs its own approval, a new job ID and a passing baseline preflight at its own pins.
