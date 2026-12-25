# F-052 frozen task acceptance

Frozen before implementation on claim base `c83f25776f83aadc11a62acc7c0269810e64b356`.
Promoted F-046 integration: `19418d37c41ae8000eb474b2d8dce8dd2c853025`.
F-007 `ACCEPTANCE.md`, F-015 `F-015-ACCEPTANCE.md`, F-028 `F-028-ACCEPTANCE.md`, and F-046 `F-046-ACCEPTANCE.md` remain frozen and applicable.

Synthetic signer, recipient, and scope labels only. No real sender enrollment. No real credential delivery. Published pending `scope01` is not a service grant and is not modified. A repo-only self-asserted scope label is not an owner grant.

## Positive

1. Signed same-repo encrypt requires `--signing-key` and `--scope-id`, then writes a schema-3 manifest whose exact bytes bind opaque `scope_id`, `scope_recipient_id`, intended `scope_purpose`, and encrypt-time `source_commit`.
2. The detached OpenSSH signature covers those exact manifest bytes.
3. Authorized inject requires `--require-signature`, external allowed-signers trust, `--signer-id`, and `--scope-id`.
4. Authorized inject accepts a synthetic roundtrip only when the caller scope matches the signed binding, the publication pin contains a matching authorized label, and the trusted child restores the payload hash.
5. Encrypt-time `source_commit` and inject `--pin-commit` are distinct pins: source is HEAD when the envelope was created; publication is the later commit that contains the published blobs.
6. The unsigned same-repo path without `--require-signature` remains schema 2 and fixture-only.

## Negative, fail closed

1. Authorized inject rejects a caller-supplied scope different from the signed manifest binding before decryption.
2. Authorized inject rejects a signed schema-2 manifest that lacks scope binding.
3. Missing, mismatched, pending, or otherwise unauthorized labels are rejected before decryption. Binding a pending label does not authorize it.
4. Signature, replay, and version failures remain rejected before decryption.
5. Schema-3 authorized envelopes are rejected on the unsigned synthetic inject path.
6. Failed checks do not start the trusted child.
7. Existing F-007, F-015, F-028, and F-046 self-tests still pass after signed fixtures supply `--scope-id`.
8. `node --test` on the pinned base still passes; Factory tests are unmodified.

## Migration

F-028/F-046 signed envelopes used schema 2 and did not bind scope. After this change, signed encrypt writes schema 3 with scope binding. Authorized inject no longer accepts schema-2 signed manifests. Re-encrypt and re-sign any synthetic fixture that must take the authorized path. Unsigned schema-2 fixtures remain valid only on the legacy unsigned path.

## Out of scope

Real secret delivery, public envelope publication, recipient-registry change, authorizing pending `scope01`, protected runtime changes, and extra paid services.
