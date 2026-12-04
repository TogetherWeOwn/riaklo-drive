# Engineering Guidelines

## Production facts

> Ground truth for measuring, optimizing or changing infra in this repo. Read this before any climb, cost/perf work or deploy change. Each fact cites the file and line on `main` it comes from; `t3-prodfacts` (server, hourly + before every climb/codepass) fails when a cited snippet no longer matches. If you change a cited config, update the fact in the same PR.

- **Hosting/runtime:** one Rust Cloudflare Worker (workers-rs, wasm32) built with worker-build. [`workers/api/wrangler.toml:2`] `main = "build/worker/shim.mjs"` [`workers/api/wrangler.toml:30`] `command = "worker-build --release"`
- **No containers, no SQL database yet:** pure Workers only. [`workers/api/wrangler.toml`] !`containers` [`workers/api/wrangler.toml`] !`d1_databases`
- **Branding:** the product name lives only in the APP_NAME var. [`workers/api/wrangler.toml:24`] `APP_NAME = "Riaklo Drive"`
- **Environments:** a single workers.dev deployment for now; preview URLs off; no custom domain. [`workers/api/wrangler.toml:4`] `workers_dev = true` [`workers/api/wrangler.toml:5`] `preview_urls = false`
- **Observability:** API and web Workers have Workers Logs and Traces at full sampling with query strings removed. The beta Workers write aggregate signals and platform CPU to Analytics Engine. [`workers/api/wrangler.toml:10`] `head_sampling_rate = 1` [`workers/api/wrangler.toml:17`] `[observability.traces]` [`web/wrangler.toml:17`] `redact_query_string = true` [`web/wrangler.toml:23`] `[observability.traces]` [`web/wrangler.toml:29`] `[[analytics_engine_datasets]]` [`workers/telemetry/wrangler.toml:8`] `[[analytics_engine_datasets]]`
- **Deploy path:** CI runs fmt, clippy, tests and the wasm32 build on PRs and main pushes; no deploy job yet. [`.github/workflows/ci.yml:6`] `branches: [main]`
- **Operator controls:** Drive enrollment pause and file read-only mode default off. [`web/wrangler.toml:40`] `DRIVE_ENROLLMENT_PAUSED = "false"` [`web/wrangler.toml:41`] `DRIVE_READ_ONLY = "false"`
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

## Drive beta release and rollback

- Release from green main through the protected workflow under §2 step 8 of the working model. Record the SHA, test-site proof, staging smoke, rollback version and release reviewer approval in the release thread. Get the Privacy & Legal Officer's check through the queue before handling member data. Keep preview credentials confined to synthetic Workers and use the shared issuer and authorized Kofra storage in the live environment.
- Set `DRIVE_ENROLLMENT_PAUSED=false` and `DRIVE_READ_ONLY=false` for normal operation. Wrangler variables belong in the target web Worker environment. Apply its D1 migrations before deploying, retain the export signing secret, and verify `/health` serves the released SHA. Smoke sign-in, a 10 MB upload, a byte-matching download and a complete export. Verify that errors show a request ID and that RUM, Workers Logs and Traces are on.
- For isolated proof, use the [lifecycle test site procedure](docs/drive-preview.md#trash-export-and-closed-workspaces) with a fresh Drive lane and the baseline S3 fixture profile. Run `python3 tests/release_smoke.py prepare` from `web/` with the test URL in `TRANSFER_TEST_URL` and both preview key secrets in the test process environment. Switch both flags on for the same site, keep its bindings and secrets, and run `python3 tests/release_smoke.py rollback`. Restore both flags to off and delete the test site after recording the proof.
- For the CX gate, run 20 first-use journeys on a 10 Mbps uplink. Record how many participants sign in and complete a 10 MB upload unaided within two minutes. Start the clock when a participant starts sign-in. Count failures and timeouts in the denominator. The gate is 90% or higher. Check that failed sign-in, opening files, starting an upload, sending data and saving the file each show the failing step, recovery action and request ID. Use synthetic HTTP timings to verify service latency and use participant sessions to verify unaided use.
- To pause admissions, deploy the current validated web build with `DRIVE_ENROLLMENT_PAUSED=true`. Confirm that a new account is refused, an enrolled member can sign in again, and an existing session still works. The current preview adapter proves this with durable synthetic account admission. Wire the pause at the live adapter's admission step after it verifies the shared-core account ID and before any new enrollment is committed. Check the existing admission record there on return visits.
- To roll back a write regression, deploy with both switches set to `true`. Verify that uploads (start, part, finish and discard), library edits, Trash restore and workspace closure return the read-only response. Existing writes admitted by the previous version can finish during rollout. Sign-in for enrolled members, listing, downloads and all export pages and links continue to work within existing retention windows. Scheduled retention and stale upload cleanup continue under their current deadlines.
- Keep the storage service, D1 database and export key in place during rollback. Check an existing member can open a file, export all pages including retained Trash and download the exported bytes. Watch health, request errors and transfer signals for 30 minutes. Use the previous reviewed **read-capable** version with both flags enabled if the current build cannot serve reads. After the fix passes staging, reopen writes first, verify the member journey, and resume enrollment separately. Record the final flag values and smoke results in the release thread.
