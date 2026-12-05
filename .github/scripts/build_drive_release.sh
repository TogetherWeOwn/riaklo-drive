#!/usr/bin/env bash
set -euo pipefail

bundle=$1
mkdir -p "$bundle"/{api,web,tail}
wrangler="$PWD/web/node_modules/.bin/wrangler"

cp workers/api/build/{index.js,index_bg.wasm} "$bundle/api/"
cp -R web/.svelte-kit/cloudflare/client "$bundle/assets"
cp -R web/migrations "$bundle/migrations"

(
  cd web
  "$wrangler" deploy --config wrangler.toml --env production --dry-run --outdir "$bundle/web"
)
(
  cd workers/telemetry
  "$wrangler" deploy --env production --dry-run --outdir "$bundle/tail"
)
# Wrangler writes build notes and source maps beside the uploadable modules.
find "$bundle"/{web,tail} -maxdepth 1 -type f \( -name README.md -o -name '*.map' \) -delete
