#!/usr/bin/env bash
# Deploys main to production. Called by .github/workflows/deploy-production.yml
# after setup-ci-deps installed Rust and the web app dependencies: builds the
# bundle and deploys the telemetry, storage and web Workers (deploy_drive.py
# production). Refuses unless the production environment sets
# DRIVE_CORE_PROD_LIVE=true and the Workers keep storage, retention, abuse
# handling and shared sign-in switched off. Credentials come from the production
# GitHub environment through the step env.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT

bash "$root/scripts/build-release-bundle.sh" "$out"
mkdir "$out/deploy"
tar -xzf "$out/drive-release.tar.gz" -C "$out/deploy"
export DRIVE_WRANGLER="$root/web/node_modules/.bin/wrangler"
export WRANGLER_SEND_METRICS=false

python3 -B "$root/.github/scripts/deploy_drive.py" production "$out/deploy"
