# F-015 frozen task acceptance

Frozen before implementation on claim base `284a1061601f8bd453a0fee78b847df72accbf1e`.
F-007 `ACCEPTANCE.md` remains frozen and applicable. These checks cover the same-repo contract only.

Synthetic recipients and fixtures only. No real credentials. No encryption to a live service.

## Positive

1. Same-repo encrypt writes age ciphertext and sanitized manifest under `coordination/secrets/envelopes/` of an explicit Factory checkout.
2. Manifest records envelope id, ciphertext SHA-256, recipient fingerprint, pinned source commit, version, and timestamp. It does not treat a self-asserted sender string as trust.
3. Inject reads envelope and manifest from a pinned commit, verifies hashes and verified recipient metadata at that commit, then delivers plaintext to an explicit trusted child.
4. Valid synthetic same-checkout roundtrip restores the original payload SHA-256.

## Negative, fail closed

1. Path escape or symlink under the envelopes directory is rejected.
2. Pending, revoked, missing, or fingerprint-mismatched recipient is rejected.
2a. Same-repo encrypt rejects a verified recipient JSON that is not the pinned checkout registry entry under `coordination/secrets/recipients/`.
3. Forged or mismatched pinned commit, envelope hash, or manifest is rejected.
4. Replay of an envelope id is rejected using local state outside the checkout.
5. Wrong key and tampered ciphertext fail; no child delivery.
6. Identity, plaintext, decrypted artifacts, and replay logs inside the checkout are rejected.
7. No plaintext or private state appears in Git status of the candidate or captured logs.
8. Temporary decrypt artifacts are cleaned up.
9. No automatic publishing.
10. Existing F-007 self-test still passes.
11. `node --test` on the pinned base still passes; Factory tests are unmodified.

## Out of scope

Real secret delivery, public envelope publication in this candidate, protected runtime changes, and extra paid services.
