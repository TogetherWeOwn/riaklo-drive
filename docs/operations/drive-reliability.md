# Drive reliability watch

The private cron Worker checks the public landing page and help page and opens the account data page as a guest every five minutes. It expects two HTTP 200 pages and the application's HTTP 401 sign-in page with its visible request ID. Each check requires HTML, its route marker, and an application request ID. Redirects, transport failures, and eight-second timeouts fail the check. The public slot succeeds only when both public routes succeed. The account probe checks the guest entry to account data. Signed-in activity and issuer availability need their own evidence.

The Worker stores all route outcomes together in one Analytics Engine point indexed by scheduled slot. Duplicate delivery counts once per route and slot, with a failure winning over success. The release gate is **at least 99.9% successful public slots over a rolling 30 days**. The account check uses the same alert threshold. Read the observed and missing counts alongside the percentage. A passing gate needs a complete window with zero missing slots. A gap means scheduled checks are absent and should prompt a look at the cron and analytics pipeline.

The **seven-day signed-in 5xx rate** is the number of HTTP 500–599 responses divided by all requests marked `signed_in` after Drive verifies a session. The SQL API weights sampled request counts. The gate requires **strictly below 0.5%**, seven days of monitoring, and some signed-in traffic. An empty denominator returns `null`. Failures before session verification, Worker terminations without an application response, and errors after a response starts streaming belong to the runtime and transfer signals. Preview and fixture traffic belongs in its own dataset. [Beta signals](beta-signals.md) · [Cloudflare SQL API sampling](https://developers.cloudflare.com/analytics/sql-api/datasets/#workers-analytics-engine-datasets)

## Seven-day readout

In a shell with `CLOUDFLARE_ACCOUNT_ID` and an Account Analytics Read token in `CLOUDFLARE_API_TOKEN`, use Node 24 from the repository root.

```sh
node workers/reliability/readout.ts SIGNALS_DATASET UPTIME_DATASET MONITORING_START
```

Pass the same dataset names and monitoring start as the cron Worker. Use a start with `Z` or `+00:00`, aligned to a five-minute slot. Keep it fixed across redeploys. The readout shows public, account, and individual route counts at seven and 30 days, plus signed-in request and 5xx counts at seven days. The windows are half-open in UTC, ending at the reported `end`. The query leaves five to ten minutes for ingestion. Keep the UTC window end, observed and missing slot counts, signed-in denominator and 5xx numerator in the beta record. A short staging run establishes that the metrics and alerts work. The launch gates need full windows from the launch environment.

## Deploy and operate

- For isolated proof, use an unused `ts-riaklo-drive<slug>-web` on workers.dev with its own synthetic data, Web Analytics registration, and `DRIVE_SIGNALS` dataset. The library preview with retention off supplies a signed-in HTTP 503 at `/data` for the alert drill. [Library preview setup](drive-preview.md#d1-library-preview)
- Use the cron Wrangler config with the lane's own Worker and separate uptime dataset. Set `DRIVE_ORIGIN` to the exact public HTTPS origin, `DRIVE_SIGNALS_DATASET` to the web Worker's dataset, and `DRIVE_UPTIME_DATASET` to the dataset bound as `DRIVE_UPTIME`. Set `DRIVE_RELIABILITY_START` to the first five-minute UTC boundary after cron propagation. Set both cron expressions from the config. The Analytics SQL binding queries within the Worker's account. [Cron Wrangler config](../../workers/reliability/wrangler.toml)
- Set `DRIVE_RELIABILITY_ALERT_URL` and `DRIVE_RELIABILITY_ALERT_KEY` as Worker secrets. Use an operator-controlled HTTPS endpoint that accepts an authenticated JSON POST and deduplicates on `Idempotency-Key`. The key stays stable for the same issue set within each UTC hour. The evaluator runs every 15 minutes. It delivers threshold breaches, probe gaps in the latest hour, and query failures. Search Workers Logs for `drive_reliability_alert` and `drive_reliability_evaluation`. A failed delivery makes the scheduled invocation fail and the next evaluation retries while the condition persists.
- Leave a healthy observation in each probe and verify the test receiver accepted a breach before recording staging proof. Delete the cron Worker, test web and receiver Workers, D1, and Web Analytics registration afterward. Synthetic, aggregate Analytics Engine events expire under Cloudflare's three-month retention.
- The production config targets the Drive custom domain with cron disabled. Enable it through the protected Drive beta release and confirm both scheduled runs and the operator destination. Before live launch, the [release evidence](drive-abuse-runbook.md) must cover the member-data path, and the Release Reviewer must check it. To suspend evaluation and probes, remove the monitor Worker’s cron triggers through the release path.

Each lane adds 288 probe invocations, 864 HTTP requests, 288 uptime datapoints, and up to 192 SQL queries per day. The signed-in metric reuses existing web request signals. The probe and alert evaluation require no AI service.
