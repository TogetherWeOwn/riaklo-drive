---
name: test-app
description: Use when a change to Riaklo Drive must be checked in a real deployment, not only by unit tests.
---

For local Workers, build the storage Worker (`cd workers/api && worker-build --release -- --locked`), then in `web/` run `npm run build` and the matching `node tests/transfers_local.mjs --<flow>` smoke (`--lifecycle`, `--beta`, `--view`, `--abuse`, `--shares`, `--observability`). For a workers.dev proof follow [docs/operations/drive-preview.md](../../../docs/operations/drive-preview.md) with a synthetic `drive`-prefixed lane, and record the request IDs it prints.
