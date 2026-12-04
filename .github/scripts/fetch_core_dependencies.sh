#!/usr/bin/env bash
set -euo pipefail

test -n "${CORE_S3_READ_TOKEN:-}"
authorization="$(printf 'x-access-token:%s' "$CORE_S3_READ_TOKEN" | base64 -w0)"
printf '::add-mask::%s\n' "$authorization"
unset CORE_S3_READ_TOKEN

GIT_CONFIG_COUNT=1 \
  GIT_CONFIG_KEY_0=http.https://github.com/TogetherWeOwn/riaklo.git.extraHeader \
  GIT_CONFIG_VALUE_0="Authorization: Basic $authorization" \
  GIT_TERMINAL_PROMPT=0 \
  CARGO_NET_GIT_FETCH_WITH_CLI=true cargo +stable fetch --locked
