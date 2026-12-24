# F-028 frozen task acceptance

Frozen before implementation on claim base `973292089ed5239975c4513e946e4c9faa19e50f`.
F-007 `ACCEPTANCE.md` and F-015 `F-015-ACCEPTANCE.md` remain frozen and applicable.

Synthetic signer and recipient only. No real sender enrollment. No real credential delivery.

## Positive

1. Same-repo encrypt can write age ciphertext, sanitized manifest, and a detached OpenSSH signature over the exact manifest bytes under `coordination/secrets/envelopes/`.
2. The signed manifest binds envelope id, version, ciphertext SHA-256, recipient fingerprint, and source pin.
3. Authorized inject verifies the detached signature against an allowed-signers file outside the checkout before decryption, then delivers plaintext to an explicit trusted child.
4. Valid synthetic signed roundtrip restores the original payload SHA-256.

## Negative, fail closed

1. Missing signature, missing allowed-signers file, allowed-signers inside the checkout, or repo-supplied key without external trust is rejected.
2. Wrong signer, untrusted signer, or modified manifest or ciphertext is rejected before decryption.
3. Version mismatch, pin mismatch, replay, and wrong recipient are rejected.
4. Failed checks do not start the trusted child.
5. Signing key, identity, plaintext, and replay logs stay outside the checkout and off argv except as file paths.
6. Legacy unsigned same-repo inject remains available only as an explicit synthetic fixture path and is not an authorized real delivery path.
7. Existing F-007 and F-015 self-tests still pass.
8. `node --test` on the pinned base still passes; Factory tests are unmodified.

## Out of scope

Real secret delivery, public envelope publication in this candidate, protected runtime changes, and extra paid services.
