# Drive beta signals

The web Worker and private storage service use full Workers Logs and Traces sampling. Wrangler removes URL query strings, and request errors emit only a route template, status, wall time and the UUID from the response. Given a member's reference, run `t3-trace <request-id> --worker <web-worker> --since 1h`. Keep Cloudflare Web Analytics bound on every HTML surface in the lane.

Deploy the private telemetry Tail Worker before either producer and bind both producers to it. Its script-name allowlist maps to `web` and `api` before recording platform invocations and CPU. The web Worker records app request statuses and wall times independently of tail delivery. Bind the same Analytics Engine dataset to the web and telemetry Workers. Give each test site its own dataset. For the beta, use the dataset named in the default Wrangler configs, bind the beta D1 database and apply its migrations before enabling traffic. The hourly storage snapshot requires this D1 binding.

| `index1` | `blob1` | `blob2` | Numeric columns in order |
| --- | --- | --- | --- |
| `request` | Route template | `signed_in` or `public` | HTTP status, wall ms to response |
| `worker` | `web` or `api` | Runtime outcome | CPU ms, wall ms, HTTP status or 0 |
| `sign_in` | | `attempt`, `session`, `existing` or `redirect` | |
| `activation` | | `first_upload` | |
| `listing` | | `ok` or `error` | Wall ms through authorization and listing |
| `search` | | `ok` or `error` | Wall ms through authorization and name search |
| `upload` | | `started`, `completed`, `cancelled` or `expired` | Completed decimal GB |
| `download` | `file` or `export` | `ok`, `error` or `cancelled` | Streamed decimal GB, ms to first byte (−1 if absent), ms to completion |
| `d1` | | | D1 `rows_read`, `rows_written` for successful statements |
| `stored` | | | Published S3 decimal GB at the hourly snapshot |

Sum `_sample_interval` for event counts and multiply numeric values by `_sample_interval` before summing in the Analytics Engine SQL API. Use fixed calendar windows and record sample counts along with percentiles. The SQL API for Cloudflare Monitors applies weights automatically.

- Sign-in success uses established sessions divided by attempts after excluding already-established sessions. The preview adapter measures only synthetic sign-in. Future issuer wiring must emit success after its callback establishes the session.
- Upload completion rates use distinct starts and terminal outcomes after allowing outstanding starts time to resolve. Explicit aborts are user cancellations, expired reservations are incomplete, and failed part retries appear in request status counts. D1 updates the first-upload marker atomically with publication. Replayed completion does not increment activation or completed storage. At rollout, the migration seeds the marker from retained uploads. The metric's historical coverage excludes accounts whose uploads were all permanently purged before the migration.
- Downloads track authenticated storage lookups and bytes read from the upstream stream until completion, error or cancellation. The baseline separately verifies the client-side hash. Use terminal outcomes and exclude cancellations from the success denominator.
- Use equally spaced `stored` snapshots for the period's average committed GB and all `download` bytes for transfer estimates, including partially streamed failures. The estimate omits unfinished multipart storage, provider-side retries, failed D1 statements and shared Cloudflare allowances. Reconcile against provider usage before widening the cohort. There is no KV usage in the current Drive path.

For staging, follow the transfer preview deployment with a fresh lane, the D1 library fixture and the test S3 fixture's `FIXTURE_PROFILE=baseline` mode. Set `MOCK_LANE` and `KOFRA_S3_PREFIX=lanes/<key>` to the same lane key. Run `python3 web/tests/beta_baseline.py <workers.dev-origin>` with `PREVIEW_KEY` in the environment. The probe runs HTTP journeys through the real web Worker, D1 and pinned S3 adapter, with synthetic sign-in and storage. It leaves the synthetic objects in place for the stored GB snapshot. Use a fresh database and fixture Worker for each run, and remove the test site after recording the snapshot and checking an intentional error's response reference with `t3-trace`. Measure browser responsiveness and additional launch regions separately.
