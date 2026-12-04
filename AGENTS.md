# Engineering Guidelines

## Production facts

> Ground truth for measuring, optimizing or changing infra in this repo. Read this before any climb, cost/perf work or deploy change. Each fact cites the file and line on `main` it comes from; `t3-prodfacts` (server, hourly + before every climb/codepass) fails when a cited snippet no longer matches. If you change a cited config, update the fact in the same PR.

- **Hosting/runtime:** one Rust Cloudflare Worker (workers-rs, wasm32) built with worker-build. [`workers/api/wrangler.toml:2`] `main = "build/worker/shim.mjs"` [`workers/api/wrangler.toml:29`] `command = "worker-build --release"`
- **No containers, no SQL database yet:** pure Workers only. [`workers/api/wrangler.toml`] !`containers` [`workers/api/wrangler.toml`] !`d1_databases`
- **Branding:** the product name lives only in the APP_NAME var. [`workers/api/wrangler.toml:24`] `APP_NAME = "Riaklo Drive"`
- **Environments:** a single workers.dev deployment for now; preview URLs off; no custom domain. [`workers/api/wrangler.toml:4`] `workers_dev = true` [`workers/api/wrangler.toml:5`] `preview_urls = false`
- **Observability:** API and web Workers have Workers Logs and Traces at full sampling with query strings removed. The beta Workers write aggregate signals and platform CPU to Analytics Engine. [`workers/api/wrangler.toml:10`] `head_sampling_rate = 1` [`workers/api/wrangler.toml:17`] `[observability.traces]` [`web/wrangler.toml:17`] `redact_query_string = true` [`web/wrangler.toml:23`] `[observability.traces]` [`web/wrangler.toml:29`] `[[analytics_engine_datasets]]` [`workers/telemetry/wrangler.toml:7`] `[[analytics_engine_datasets]]`
- **Deploy path:** CI runs fmt, clippy, tests and the wasm32 build on PRs and main pushes; no deploy job yet. [`.github/workflows/ci.yml:6`] `branches: [main]`
- **Storage activation:** the Kofra customer tenant is disabled by default. [`workers/api/wrangler.toml:26`] `KOFRA_TENANT_ENABLED = "false"`
- **Storage verification:** the isolated test Worker uses the tagged shared Kofra S3 client and declares the S3 credential bindings as Worker secrets. [`workers/kofra-smoke/Cargo.toml:14`] `kofra-s3 = { git = "https://github.com/TogetherWeOwn/riaklo.git", tag = "kofra-s3-v0.1.0", features = ["workers"] }` [`workers/kofra-smoke/wrangler.toml:22`] `required = ["KOFRA_ACCESS_KEY_ID", "KOFRA_SECRET_ACCESS_KEY", "SMOKE_TOKEN"]`

## What this project is
Riaklo Drive at drive.riaklo.com: file storage, sync and sharing on Kofra S3, built on the Riaklo shared core (TogetherWeOwn/riaklo). It replaces the retired standalone Drive (qerith), which stays reference-only: read it for ideas, never copy it wholesale. Owner approved the Riaklo suite 2026-11-29: Rust + SvelteKit on a shared core, per-app repos, bundles plus à la carte plans and pay-as-you-go storage, all on Kofra S3. Operator: TWO Gaming LLC. Rows: `/home/ubuntu/t3-handoff/progress/riaklo.queue.md`.

## Rules
- **Rename-proof:** never hardcode the product name in crate names, identifiers, code, payloads or tests; read it from `APP_NAME`. Deployment identifiers stay in wrangler config only.
- **Public pages stay public:** never put Cloudflare Access (or any login wall) in front of public pages; only admin surfaces may use it.
- **Observability on every page:** Cloudflare RUM (Web Analytics) on every HTML page; Workers Logs + Traces on every production Worker; every error a user can see shows a request id.
- **Decision models first:** any AI step in a workflow calls a decision model (Clef, Clairic, Jev / Cloudflare Workers AI) before a heavier LLM.
- **Member data:** anything that stores or processes member data (accounts, files, billing, mail) gets the Privacy & Legal Officer's check before it goes live; the lead asks, through the queue row.
- **Storage:** member files live on Kofra S3 through the shared core's S3 client; no other object store for member data.
- **Never commit secrets** (API keys, tokens, Stripe keys). They live in Worker secrets only.
- **No README.md.**
- **Core first:** accounts, auth, billing and the S3 client come from the shared core; never re-implement them here.

## Engineering discipline
- Follow `/home/ubuntu/t3-handoff/T3-WORKING-MODEL.md` for task execution, reviews and the release gate.
- Run `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test` and the wasm32 build locally before pushing. Keep CI lean with concurrency cancellation.
