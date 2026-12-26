# Reproducible cloud reviewer toolchain (Linux x86_64)

This is an optional, scratch-only recovery procedure for ordinary repository-only review when the hosted shell has the wrong Node version or lacks `age`/`age-keygen`. It does not install Factory services, change the acceptance oracle, authorize promotion, or establish any subscription, Docker, or owner-laptop capability.

## Pins and provenance

The recovery was observed on Linux x86_64 (Node calls this x64; the age release calls it amd64). Check `uname -s` and `uname -m`. These specific archives are not for Linux arm64 or macOS; stop rather than use them on another architecture. For a new platform or changed repository Node pin, obtain the corresponding official artifact and independently verify its published checksum before use.

| Tool/archive | Published SHA-256 source | Expected SHA-256 |
| --- | --- | --- |
| [node-v24.11.0-linux-x64.tar.xz](https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-x64.tar.xz) | [Node's release checksum manifest](https://nodejs.org/dist/v24.11.0/SHASUMS256.txt), exact filename | `46da9a098973ab7ba4fca76945581ecb2eaf468de347173897044382f10e0a0a` |
| [age-v1.4.0-linux-amd64.tar.gz](https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz) | [age v1.4.0 release asset metadata](https://api.github.com/repos/FiloSottile/age/releases/tags/v1.4.0), asset `digest` (`sha256:` prefix) | `63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd` |

Both checksums above were independently read from those official release sources and matched the actual recovered archives. The Node pin in this revision's `mise.toml` is 24.11.0. age 1.4.0 is the verified recovery version, not a claimed pre-existing repository pin. The digests verify these artifact bytes, not an arbitrary archive with the same name.

## Recover locally

Run the following in a disposable Bash shell. It assumes existing `curl`, `tar` (gzip and xz support), `sha256sum`, Git, and GNU `stat`. Use normal verified TLS for all network operations, including release metadata, redirects and Git. If the execution environment supplies an approved CA bundle not in the system trust store, set `SSL_CERT_FILE` to that existing trusted bundle before running (the procedure passes it to curl and Git). Do not disable TLS verification or import an untrusted certificate. If DNS, approved network access or verified TLS fails, stop and record the prerequisite blocker; do not attempt a bypass or a paid service.

Use a new private scratch cache by default. To reuse previously downloaded archives, set `FACTORY_TOOL_CACHE` explicitly to an existing private, mode-0700, user-owned scratch directory dedicated to this workflow; do not point it at a repo checkout, shared untrusted cache or production installation. The procedure verifies cached archives each time before extracting them in a fresh scratch subdirectory. A checksum mismatch is a hard failure; investigate the artifact before replacing it. No root, global install, profile edits, credential setup, extra service, or provider calls.

```sh
set -eu
umask 077
test "$(uname -s)" = Linux
test "$(uname -m)" = x86_64

cache="${FACTORY_TOOL_CACHE:-}"
if [ -z "$cache" ]; then
  cache=$(mktemp -d "${TMPDIR:-/tmp}/factory-review-tools.XXXXXX")
else
  test -d "$cache"
  test -O "$cache"
  test ! -L "$cache"
  test "$(stat -c %a "$cache")" = 700
fi
cd "$cache"
cache=$(pwd -P)

download() {
  archive=$1
  url=$2
  if [ -e "$archive" ] || [ -L "$archive" ]; then
    test -f "$archive"
    test ! -L "$archive"
    return
  fi
  part=$(mktemp "$cache/download.XXXXXX")
  if [ -n "${SSL_CERT_FILE:-}" ]; then
    curl --fail --silent --show-error --location --proto '=https' \
      --proto-redir '=https' --max-time 180 --cacert "$SSL_CERT_FILE" \
      --output "$part" "$url"
  else
    curl --fail --silent --show-error --location --proto '=https' \
      --proto-redir '=https' --max-time 180 --output "$part" "$url"
  fi
  mv "$part" "$archive"
}

download node-v24.11.0-linux-x64.tar.xz \
  https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-x64.tar.xz
download age-v1.4.0-linux-amd64.tar.gz \
  https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz

# Both archives must match before extraction.
printf '%s  %s\n' \
  46da9a098973ab7ba4fca76945581ecb2eaf468de347173897044382f10e0a0a node-v24.11.0-linux-x64.tar.xz \
  63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd age-v1.4.0-linux-amd64.tar.gz \
  | sha256sum -c -

tools=$(mktemp -d "$cache/tools.XXXXXX")
tar -xJf node-v24.11.0-linux-x64.tar.xz -C "$tools"
tar -xzf age-v1.4.0-linux-amd64.tar.gz -C "$tools"
export PATH="$tools/node-v24.11.0-linux-x64/bin:$tools/age:$PATH"

# Fail closed on tool version mismatch.
test "$(node --version)" = v24.11.0
test "$(age --version)" = v1.4.0
test "$(age-keygen --version)" = v1.4.0
node --version
age --version
age-keygen --version
```

These are shell-local PATH changes only. Subsequent independent runs can reuse the verified archives without redownloading them. In a new shell, repeat the verification and PATH setup or use a known intact previously verified extraction in the same private environment.

## Run the exact preserved baseline

After the recovery above, use a separate clean checkout of the exact coordinator-pinned main SHA, not the owner's checkout and not a moving branch. Set `FACTORY_MAIN_SHA` to that full 40-character commit from the trusted dispatch snapshot. The following fetches only if the commit is not already in the clone; if the exact pin cannot be obtained, stop.

```sh
set -eu
pin="${FACTORY_MAIN_SHA:?Set the exact pinned origin/main commit}"
printf '%s\n' "$pin" | grep -Eq '^[0-9a-f]{40}$'
if [ -n "${SSL_CERT_FILE:-}" ]; then
  export GIT_SSL_CAINFO="$SSL_CERT_FILE"
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/factory-review-checkout.XXXXXX")
git clone --no-checkout --no-tags https://github.com/mattl3w1s/factory.git "$work/checkout"
cd "$work/checkout"
if ! git cat-file -e "$pin^{commit}"; then
  git fetch origin "$pin"
fi
git checkout --detach "$pin"
test "$(git rev-parse HEAD)" = "$pin"
test -z "$(git status --porcelain)"
# Check the pinned repository's Node requirement before using these tools.
grep -Eq '^node = "24\.11\.0"$' mise.toml
node --version
age --version
age-keygen --version

node --test
test -z "$(git status --porcelain)"
```

Record the exact SHA, observed tool versions, verified archive checksums, test exit/result counts (including failures and skips), and clean checkout status. For the recovery on main `c600f166df20b0b446e79489490d5dd183e21a93`, the pinned native Linux Node suite passed 26/26 with these tool versions; that historical observation is not a guarantee for another SHA. Never suppress an existing failure or replace tests to get a pass.

The ordinary development R contract still requires a fresh independent exact-candidate review, preserved test suite and relevant task checks, then fresh integration verification after C authorizes that exact candidate. This baseline evidence is neither a candidate-specific nor an integration-specific pass, and it is not a Docker oracle run, a real native subscription smoke, or owner-Mac evidence. Usage/quota are unknown when the provider does not expose them; a dependency check or a passing test does not prove anything about remaining usage. Keep raw outputs and private host paths local; publish only sanitized evidence.
