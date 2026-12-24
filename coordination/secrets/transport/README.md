# Secret transport CLIs

Deterministic age encrypt/inject helpers for Factory development. Synthetic fixtures only unless a recipient is independently verified, a private envelope repository exists, and service scope is authorized.

These tools do not change Factory runtime, tests, or the verification oracle. They never publish Git commits.

## Prerequisites

- Official `age` on `PATH`
- Node 24
- Recipient JSON with `status=verified` and matching SHA-256 fingerprint
- Explicit private repository directory; this tool does not create remotes or push

## Encrypt

Reads the secret from stdin. Do not pass plaintext on argv.

```sh
node coordination/secrets/transport/encrypt.mjs \
  --recipient-file /private/recipient.json \
  --envelope-id opaque01 \
  --private-repo /private/envelopes \
  --sender local-dev \
  --version 1 \
  < /private/secret.bin
```

Writes `envelopes/<id>.age`, `envelopes/<id>.manifest.json`, and updates `replay.json`. Pending, revoked, or fingerprint-mismatched recipients fail closed.

## Inject

Decrypts locally and starts an explicit trusted child. Default delivery is child stdin. `--allow-env NAME` is allowed only for `^[A-Z][A-Z0-9_]{0,63}$`.

```sh
node coordination/secrets/transport/inject.mjs \
  --identity /private/identity.txt \
  --envelope /private/envelopes/envelopes/opaque01.age \
  --manifest /private/envelopes/envelopes/opaque01.manifest.json \
  --replay-log /private/inject-replay.json \
  --expect-sender local-dev \
  --expect-version 1 \
  -- node /private/hash-stdin.mjs
```

Never eval or source the payload. Errors omit payload and identity contents.

## Checks

```sh
node coordination/secrets/transport/self-test.mjs
node --test
```

See `ACCEPTANCE.md` for the frozen positive and negative cases.

## Limitations

- Age confidentiality is not sender authentication. Manifest sender/version checks are local policy only.
- File identities are readable by the laptop OS account.
- No memory-wiping guarantee.
- Replay logs are local files, not a distributed lock.
- Real credentials stay out of Git, prompts, and this public repository.
