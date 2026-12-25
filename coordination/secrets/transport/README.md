# Secret transport CLIs

Deterministic age encrypt/inject helpers for Factory development. Synthetic fixtures only unless a recipient is independently verified and service scope is authorized.

These tools do not change Factory runtime, tests, or the verification oracle. They never publish Git commits.

The owner policy is now self-contained Factory storage. Ciphertext and sanitized metadata belong under `coordination/secrets/envelopes/` in an explicit Factory checkout. Public ciphertext is permanent. Private keys, plaintext, decrypted artifacts, and replay logs stay outside every checkout.

The previous `--private-repo` CLI contract is historical. It remains available so the frozen F-007 checks can still run.

## Prerequisites

- Official `age` on `PATH`
- Node 24
- Verified recipient JSON at a pinned commit under `coordination/secrets/recipients/`
- Explicit Factory checkout path
- Replay log and identity outside that checkout

## Same-repo encrypt

Reads the secret from stdin. Do not pass plaintext on argv.

```sh
node coordination/secrets/transport/encrypt.mjs \
  --factory-checkout /path/to/factory \
  --recipient-id device \
  --envelope-id opaque01 \
  --replay-log /private/replay.json \
  --version 1 \
  < /private/secret.bin
```

Loads verified recipient metadata from `coordination/secrets/recipients/<id>.json` at the checkout `HEAD` and rejects external or mismatched recipient files. Writes `coordination/secrets/envelopes/opaque01.age` and `.manifest.json`. Does not commit or push.

Authorized sender authentication is a detached OpenSSH signature over the exact manifest bytes. Pass `--signing-key` pointing at a private key outside the checkout. Encrypt then also writes `opaque01.manifest.json.sig`. The signed manifest binds envelope id, version, ciphertext SHA-256, recipient fingerprint, and source pin.

## Same-repo inject

Reads the envelope and manifest from `--pin-commit`, verifies recipient metadata at that commit, then starts an explicit trusted child.

```sh
node coordination/secrets/transport/inject.mjs \
  --factory-checkout /path/to/factory \
  --pin-commit 0123456789abcdef0123456789abcdef01234567 \
  --envelope-id opaque01 \
  --recipient-id device \
  --identity /private/identity.txt \
  --replay-log /private/inject-replay.json \
  --expect-version 1 \
  -- node /private/hash-stdin.mjs
```

Pinned commit, envelope hash, and verified recipient fingerprint prove integrity and registry binding of the published blobs. They do not prove sender identity. A self-asserted sender string is not authentication, and Git authorship is not checked. Anyone with the public recipient can encrypt; a pinned commit only shows which tree published the ciphertext.

Authorized inject requires `--require-signature`, `--allowed-signers` outside the checkout, `--signer-id`, and `--scope-id`. Signature verification happens before decryption. After the signature is accepted, inject loads `coordination/secrets/scopes/<scope-id>.json` from the same pin and fails closed unless the label `status` is `authorized`, `recipient_id` matches `--recipient-id`, and `purpose` is present and not `synthetic-only`. A pending label, a `synthetic-only` purpose, a missing label, or a recipient mismatch is rejected before decryption. Trust is the external allowed-signers file, not a repo-supplied key alone. `--scope-id` without `--require-signature` is rejected.

The unsigned same-repo inject path without `--require-signature` remains only for synthetic F-015 fixtures. It is not an authorized real delivery path.

## Historical private-repo contract

F-007 `--private-repo` encrypt/inject remains for the frozen F-007 self-test. It is not the current owner policy.

## Checks

```sh
node coordination/secrets/transport/self-test.mjs
node coordination/secrets/transport/self-test-f015.mjs
node coordination/secrets/transport/self-test-f028.mjs
node coordination/secrets/transport/self-test-f046.mjs
node --test
```

See `ACCEPTANCE.md`, `F-015-ACCEPTANCE.md`, `F-028-ACCEPTANCE.md`, and `F-046-ACCEPTANCE.md`.

## Limitations

- Age confidentiality is not sender authentication.
- Pinned commit, envelope hash, and recipient fingerprint are integrity and registry-binding checks, not sender authentication.
- Authorized sender authentication requires a detached signature and an allowed-signers file outside the checkout. Unsigned synthetic inject is not authorized delivery.
- Authorized inject also requires a pinned service-scope label with `status` `authorized`, a matching recipient, and a purpose other than `synthetic-only`. Pending labels are not a service grant.
- Public ciphertext and metadata remain observable forever.
- File identities are readable by the laptop OS account.
- No memory-wiping guarantee.
- Replay logs are local files outside the checkout.
- Real credentials stay out of Git, prompts, and public reports.
- This candidate does not publish envelopes or deliver real secrets.
