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

Real secret delivery still requires verified recipient metadata, independently verified transport, authenticated sender provenance, and an authorized service scope.
