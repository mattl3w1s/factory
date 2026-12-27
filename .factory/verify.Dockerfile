# Image for the baseline-tests check: stock Node plus the pinned age tools that
# coordination/secrets/transport/self-test.mjs needs. Build before verification
# (mise run verify-image); verification itself runs with no network and --pull never.
FROM node:24.11.0-bookworm@sha256:e5bbac0e9b8a6e3b96a86a82bbbcf4c533a879694fd613ed616bae5116f6f243

FROM scratch AS age-amd64
ADD https://github.com/FiloSottile/age/releases/download/v1.2.1/age-v1.2.1-linux-amd64.tar.gz /age.tgz
FROM scratch AS age-arm64
ADD https://github.com/FiloSottile/age/releases/download/v1.2.1/age-v1.2.1-linux-arm64.tar.gz /age.tgz
FROM age-${TARGETARCH} AS age

FROM node:24.11.0-bookworm@sha256:e5bbac0e9b8a6e3b96a86a82bbbcf4c533a879694fd613ed616bae5116f6f243
COPY --from=age /age.tgz /tmp/age.tgz
# Checked here because ADD --checksum is rejected by older Docker (24.0).
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) sum=7df45a6cc87d4da11cc03a539a7470c15b1041ab2b396af088fe9990f7c79d50 ;; \
      arm64) sum=57fd79a7ece5fe501f351b9dd51a82fbee1ea8db65a8839db17f5c080245e99f ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && echo "$sum  /tmp/age.tgz" | sha256sum -c - \
 && tar -xzf /tmp/age.tgz -C /usr/local/bin --strip-components=1 age/age age/age-keygen \
 && rm /tmp/age.tgz
