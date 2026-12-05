#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

export WRANGLER_SEND_METRICS=false

lint_scripts() {
  shellcheck .github/scripts/ci_changed_areas.sh .github/scripts/potato.sh
}

check_web() {
  npm --prefix web run check
}

case "${1:---prereview}" in
  --prereview)
    base=$(git merge-base origin/main HEAD)
    declare -A areas
    while IFS='=' read -r area selected; do
      areas[$area]=$selected
    done < <(bash .github/scripts/ci_changed_areas.sh "$base" HEAD)
    lint_scripts
    if [[ ${areas[rust]} == true ]]; then cargo +stable fmt --all --check; fi
    if [[ ${areas[web]} == true ]]; then check_web; fi
    ;;
  --rust)
    crate=${2:?Supply a workspace package, for example drive-core}
    cargo +stable fmt --all --check
    cargo +stable clippy -p "$crate" --all-targets --locked -- -D warnings
    cargo +stable test -p "$crate" --locked
    ;;
  --worker)
    cargo +stable clippy -p drive-worker --target wasm32-unknown-unknown --locked -- -D warnings
    cd workers/api
    worker-build --release -- --locked
    ;;
  --web)
    lint_scripts
    check_web
    cd web
    npm run build
    out=$(mktemp -d)
    trap 'rm -rf -- "$out"' EXIT
    node_modules/.bin/wrangler types --config wrangler.toml "$out/worker-configuration.d.ts" \
      --env test --include-runtime=false --include-main-module=false
    node_modules/.bin/wrangler deploy --config wrangler.toml --env test --dry-run --outdir "$out/bundle"
    ;;
  *)
    echo "Usage: $0 [--prereview | --rust PACKAGE | --worker | --web]" >&2
    exit 2
    ;;
esac
