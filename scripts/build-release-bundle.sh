#!/usr/bin/env bash
# Builds the Drive release bundle the release workflow deploys: the Rust storage
# Worker, the SvelteKit web Worker and its assets, the telemetry Tail Worker and
# the D1 migrations (.github/scripts/build_drive_release.sh), then dry-runs it
# with .github/scripts/deploy_drive.py.
# Usage: scripts/build-release-bundle.sh <output-dir>
# Needs `npm ci` in web/ first. Leaves <output-dir>/drive-release.tar.gz.
set -euo pipefail

out="${1:?usage: scripts/build-release-bundle.sh <output-dir>}"
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
export WRANGLER_SEND_METRICS=false

if ! command -v worker-build >/dev/null || [[ "$(worker-build --version)" != *0.9.0* ]]; then
  cargo install worker-build --version 0.9.0 --locked
fi
(cd "$root/workers/api" && worker-build --release -- --locked)
(cd "$root/web" && npm run build)

bundle="$out/bundle"
rm -rf "$bundle"
(cd "$root" && bash .github/scripts/build_drive_release.sh "$bundle")
python3 -B "$root/.github/scripts/deploy_drive.py" dry-run "$bundle"
tar -czf "$out/drive-release.tar.gz" -C "$bundle" .
echo "Wrote $out/drive-release.tar.gz"
