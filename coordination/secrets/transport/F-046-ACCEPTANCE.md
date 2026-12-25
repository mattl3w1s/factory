# F-046 frozen task acceptance

Frozen before implementation on claim base `22243d764056fc317bc9c72f9031fb64240bd00c`.
Reviewed F-044 design: `215dfb342e0b61203dbb07c053d1d137c189c439`.
F-007 `ACCEPTANCE.md`, F-015 `F-015-ACCEPTANCE.md`, and F-028 `F-028-ACCEPTANCE.md` remain frozen and applicable.

Synthetic signer, recipient, and scope labels only. No real sender enrollment. No real credential delivery. Published pending `scope01` is not a service grant and is not modified.

## Positive

1. Authorized inject still requires `--require-signature`, `--allowed-signers` outside the checkout, and `--signer-id`.
2. Authorized inject also requires `--scope-id` naming a label at `coordination/secrets/scopes/<scope-id>.json` on the same pin.
3. A pinned label with `status` `authorized`, matching `recipient_id`, and a purpose other than `synthetic-only` allows a valid synthetic signed roundtrip.
4. The unsigned same-repo inject path without `--require-signature` remains available only as a synthetic fixture path.

## Negative, fail closed

1. Authorized inject without `--scope-id` is rejected before decryption.
2. `--scope-id` without `--require-signature` is rejected.
3. A missing label, pending label, `synthetic-only` purpose, recipient mismatch, or `scope_id` mismatch is rejected before decryption.
4. Failed checks do not start the trusted child.
5. Existing F-007, F-015, and F-028 self-tests still pass after fixture scopes are supplied on the authorized F-028 path.
6. `node --test` on the pinned base still passes; Factory tests are unmodified.

## Out of scope

Real secret delivery, public envelope publication, recipient-registry change, authorizing pending `scope01`, protected runtime changes, and extra paid services.
