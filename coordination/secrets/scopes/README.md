# Opaque service-scope labels

Pending public metadata only. These labels are not credentials and do not authorize delivery.

`scope01.json` is a pending synthetic-only label using the reviewed F-035 fields:

- `scope_id`
- `recipient_id`
- `purpose`
- `status`
- `created_at`

`purpose` is `synthetic-only`. `status` is `pending`. The file contains no tokens, account names, emails, hostnames, or private paths.

This pending label does not change the recipient registry, transport, or envelopes. It does not enroll a sender or approve recipient trust. `authorized` would require a separate owner or delegated review decision.

Reviewed F-057 publication rules:

- Keep `scope01.json` `pending` and `synthetic-only`. Do not change its `status` or `purpose`.
- Publish any later authorized label as a new opaque record, not by rewriting `scope01`.
- A later label uses only the reviewed F-035 fields and an already verified `recipient_id`. Publication does not modify the recipient registry or approve recipient trust.
- A real-delivery `purpose` must not be `synthetic-only`. `status` becomes `authorized` only after a separate owner or delegated independent review decision. A worker must not self-authorize.
- Signed encrypt may bind a published label. Binding is not an owner grant. Authorized inject still requires external sender trust and a matching authorized label on the publication pin.
- Pending, missing, mismatched, or repo-only self-asserted labels remain fail-closed.

This documentation does not publish a new label or activate `scope01`.

Real secret delivery still requires verified recipient metadata, independently verified transport, authenticated sender provenance, and an authorized service scope.
