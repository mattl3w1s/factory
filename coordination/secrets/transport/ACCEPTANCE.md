# F-007 frozen task acceptance

Frozen before implementation on claim base `33e9d19faddf910f38813e4df3fbe0d1a8dadce7`.
These checks are the task oracle for `coordination/secrets/transport/`. They do not modify Factory `tests/` or runtime.

Synthetic recipients and payloads only. No real credentials. No encryption to `laptop7c3e91b0` or any pending registry entry.

## Positive

1. Encrypt reads secret from stdin only and writes age ciphertext plus a manifest under an explicit private-repo path.
2. Manifest records envelope id, ciphertext SHA-256, recipient fingerprint, sender, version, and timestamp.
3. Inject decrypts a valid envelope and delivers plaintext to an explicit trusted child on stdin.
4. Optional allowlisted structured environment delivery works only for names matching `^[A-Z][A-Z0-9_]{0,63}$`.
5. Valid synthetic roundtrip restores the original payload SHA-256.

## Negative, fail closed

1. Pending recipient is rejected.
2. Revoked recipient is rejected.
3. Recipient fingerprint mismatch is rejected.
4. Wrong identity fails; no child delivery.
5. Tampered ciphertext fails; no child delivery.
6. Envelope hash mismatch is rejected.
7. Sender mismatch is rejected.
8. Version mismatch is rejected.
9. Stale or replayed envelope id is rejected.
10. Identity mode other than `0600`, or a symlink identity, is rejected.
11. Plaintext is absent from CLI arguments, Git status of the candidate, and captured logs.
12. Errors do not include payload bytes or identity contents.
13. Temporary decrypt artifacts are removed after success or failure.
14. No automatic git publish of the private repo.
15. `node --test` on the pinned base still passes; candidate does not modify Factory tests.

## Out of scope

Real secret delivery, live provider changes, protected Factory runtime paths, and marking any public recipient verified.
