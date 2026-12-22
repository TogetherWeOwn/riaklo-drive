---
name: test-app
description: Use when a change to Riaklo Drive must be checked in a real deployment, not only by unit tests.
---

For local Workers, build the storage Worker (`cd workers/api && worker-build --release -- --locked`). Then, in `web/`:

1. Run `npm run build`.
2. Bundle the Worker that the smoke loads: `npx --no-install wrangler deploy --config wrangler.toml --env <env> --dry-run --outdir .svelte-kit/<bundle>`.
3. Run the matching smoke: `node tests/transfers_local.mjs --<flow>`.

| Flow | `<env>` | `<bundle>` |
| --- | --- | --- |
| no flag, `--beta`, `--view` | `transfers` | `transfer-worker` |
| `--lifecycle`, `--abuse` | `lifecycle` | `lifecycle-worker` |
| `--shares`, `--observability` | `shares` | `share-worker` |

For a workers.dev proof follow [docs/operations/drive-preview.md](../../../docs/operations/drive-preview.md) with a synthetic `drive`-prefixed lane, and record the request IDs it prints.
