#!/usr/bin/env bash
# Deploys one release of Drive. Called by .github/workflows/release.yml.
#   staging     builds the bundle, deploys it to an isolated workers.dev site
#               with its own D1 database, checks health, request IDs, HTML and
#               the Web Analytics beacon, then deletes the site (deploy_drive.py test).
#   production  builds the bundle and deploys the telemetry, storage and web
#               Workers (deploy_drive.py production). Refuses unless the protected
#               production environment sets DRIVE_CORE_PROD_LIVE=true and the
#               Workers keep storage, retention and shared sign-in switched off.
# Needs `npm ci` in web/ first, and the Cloudflare credentials of the matching
# GitHub environment in the step env.
set -euo pipefail

target="${1:?usage: scripts/release-deploy.sh staging|production}"
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT

bash "$root/scripts/build-release-bundle.sh" "$out"
mkdir "$out/deploy"
tar -xzf "$out/drive-release.tar.gz" -C "$out/deploy"
export DRIVE_WRANGLER="$root/web/node_modules/.bin/wrangler"
export WRANGLER_SEND_METRICS=false

case "$target" in
  staging)
    # One hyphen-free lane per nightly run, so overlapping runs never share a site.
    python3 -B "$root/.github/scripts/deploy_drive.py" test "$out/deploy" \
      --site-key "drivenightly${GITHUB_RUN_NUMBER:-0}"
    ;;
  production)
    python3 -B "$root/.github/scripts/deploy_drive.py" production "$out/deploy"
    ;;
  *)
    echo "unknown target: $target" >&2
    exit 2
    ;;
esac
