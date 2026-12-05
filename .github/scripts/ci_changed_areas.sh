#!/usr/bin/env bash
set -euo pipefail

rust=false
web=false
workers=false
sweeper=false

run_all() {
  rust=true
  web=true
  workers=true
  sweeper=true
}

# Include both paths of a rename. NUL delimiters preserve unusual file names.
paths=$(mktemp)
trap 'rm -f -- "$paths"' EXIT
if git diff --no-renames --name-only -z "$1" "$2" -- > "$paths"; then
  while IFS= read -r -d '' path; do
    case "$path" in
      .github/scripts/test_site_selftest.py|.github/scripts/tests/test_test_site_sweep.py|.github/workflows/test-site-sweep.yml)
        sweeper=true
        ;;
      # The release scripts import test_site_sweep.py, so it selects all checks.
      .github/*|crates/core/*|*/migrations/*|*/support-migrations/*|\
      Cargo.lock|*/Cargo.lock|package-lock.json|*/package-lock.json|\
      npm-shrinkwrap.json|*/npm-shrinkwrap.json|pnpm-lock.yaml|*/pnpm-lock.yaml|\
      yarn.lock|*/yarn.lock|bun.lock|*/bun.lock|bun.lockb|*/bun.lockb)
        run_all
        break
        ;;
      docs/*|AGENTS.md)
        ;;
      workers/api/src/*)
        rust=true
        workers=true
        web=true
        ;;
      web/tests/*.test.ts|web/tests/support_local.mjs|web/tests/support_smoke.py)
        web=true
        ;;
      web/src/*|web/tests/*|web/worker.ts|workers/telemetry/worker.ts)
        web=true
        # Web transfer and release smoke tests need the Rust Worker artifact.
        workers=true
        ;;
      *)
        # Root config, other build inputs and new paths need the full suite.
        run_all
        break
        ;;
    esac
  done < "$paths"
else
  echo 'Could not diff the PR against its base. Running all checks.' >&2
  run_all
fi

printf 'rust=%s\nweb=%s\nworkers=%s\nsweeper=%s\n' "$rust" "$web" "$workers" "$sweeper"
