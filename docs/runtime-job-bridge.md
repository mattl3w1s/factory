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

## Execution and receipts

The bridge requires a clean local target checkout at the requested commit. It copies the pinned target into private per-job state and uses the approved config with the existing Factory verifier. The kernel restricts mock inference to its built-in `demo` fixture. The mock route checks descriptor authorization, the target pin and config pin, then runs `demo` with private data. The `verified_mock_patch` category applies only to the built-in fixture. A real target patch requires the separately gated Claude route.

The Claude route requires Darwin, `FACTORY_EXECUTION_HOST=owner_laptop`, explicit native trust via `FACTORY_TRUST_NATIVE=1`, and `FACTORY_CLAUDE_PLAN_ONLY=1` after the owner confirms extra paid usage is disabled. Only an approved Claude recipe can reach official wrapper preflight. The bridge uses a private executable copy of the existing subscription wrapper, Sonnet, and no API fallback. The cloud implementation validates the mock route and rejection of Claude on Linux. Verify the actual Mac subscription preflight and runtime separately before relying on it.

A job ID is reserved once with an atomic directory creation. A duplicate returns a rejection. If a worker stops before writing a receipt, that ID stays reserved and requires operator inspection. Record cancellation in the private registry before submission by setting `cancelled` to `true` for the exact approved bytes. This one-shot bridge has no mid-run remote cancellation. Inspect private state before authorizing any new ID.

Stdout is a single JSON receipt with status and category, approved job ID when applicable, and a patch digest and opaque artifact locator only after Factory verifies the patch. Keep the CLI output, local inputs, cloned target and patch private. A verified receipt does not merge or publish a patch, and carrying its status to GitHub is a separate explicit publication step.
