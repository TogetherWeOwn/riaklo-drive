# Drive MVP preview

The app is a SvelteKit Worker in `web/`. The Rust Worker serves its health endpoint and has a private storage service for the transfer test site. The web Worker reads the product name from `APP_NAME`.

## Local smoke

1. Run `npm ci` and `npm run build` inside `web/`.
2. Put a random preview key of at least 16 characters in the ignored `.dev.vars.test` file as `PREVIEW_KEY`. Use a throwaway key and synthetic files.
3. Run `npm run worker:dev -- --env test --ip 127.0.0.1 --var PREVIEW_HOST:127.0.0.1`. For the local RUM markup check, add `--var CF_WEB_ANALYTICS_TOKEN:00000000000000000000000000000000`.
4. Run `python3 tests/smoke.py <local-origin>` with the same key in `DRIVE_PREVIEW_KEY`. The smoke checks folder operations, a multipart transfer, the downloaded bytes, quota, user-visible request IDs and RUM markup.

## Cloudflare test site

Use the `test` environment in `web/wrangler.toml`, which uses a Drive-owned row slug and has workers.dev enabled with empty routes. The hourly sweep targets Drive row slugs beginning with `drive`. Register a manual Cloudflare Web Analytics site for the test hostname. Bind its beacon token as `CF_WEB_ANALYTICS_TOKEN`, set `PREVIEW_HOST` to the exact test hostname and set `GIT_SHA` to the tested commit. Pass a random `PREVIEW_KEY` as a Worker secret. Run the same smoke with `DRIVE_PREVIEW_SHA` set, then delete the test Worker and its analytics site.

The preview Durable Object holds a separate synthetic workspace per session. Signing out clears it immediately, and a one-hour alarm removes expired workspaces. Files are limited to 8 MiB each and 16 MiB per workspace. The browser retries from the first unacknowledged part while the page remains open. Pending uploads stay visible and can be discarded after reload.

## Shared core integration

`CoreClient` defines sign-in and session resolution. `CoreFilesClient` defines file metadata, quota, multipart operations and download URLs. The member adapter needs the shared issuer's sign-in and session endpoints, Drive metadata and quota persistence, and authorized file operations backed by the shared Kofra S3 client. The observed core HTTP API supplies only health.

A preview key is accepted only with the preview binding, secret and exact test hostname configured together. The default Worker has no preview binding. Keep preview storage synthetic. Before the live release handles member files, the Release Reviewer must check the [release evidence](drive-abuse-runbook.md).

## D1 library preview

The `library` Worker environment uses D1 for metadata and a Durable Object for short-lived synthetic sign-in sessions. The two preview keys map to distinct opaque account IDs. Signing out clears the session. Metadata remains available to the same account on its next sign-in. The library stores names, folder relationships, file sizes and timestamps. The library environment has no storage binding. The transfers environment adds the Kofra-backed adapter to the same library and sign-in flow.

For local verification, build the web app, then run these commands from `web/` with a fresh local D1 database.

```sh
npx wrangler d1 migrations apply --config wrangler.toml DRIVE_LIBRARY --env library --local
npx wrangler d1 execute --config wrangler.toml DRIVE_LIBRARY --env library --local --file tests/fixtures/library.sql
npx wrangler d1 execute --config wrangler.toml DRIVE_LIBRARY --env library --local --file tests/fixtures/library-scale-local.sql
npm run worker:dev -- --env library --ip 127.0.0.1 --var PREVIEW_HOST:127.0.0.1 --var CF_WEB_ANALYTICS_TOKEN:00000000000000000000000000000000 --var DRIVE_SEARCH_ENABLED:true
```

Set distinct random `PREVIEW_KEY` and `PREVIEW_SECOND_KEY` values between 16 and 128 characters in the ignored `.dev.vars.library` file before starting the Worker. Run `python3 tests/library_smoke.py http://127.0.0.1:8787` with those values in `DRIVE_PREVIEW_KEY` and `DRIVE_PREVIEW_SECOND_KEY`.

For a Cloudflare test site, create the lane's D1 database and put its assigned ID in an untracked copy of the Wrangler config. Keep `workers_dev = true` and `routes = []`. Apply the migrations and seed `tests/fixtures/library.sql` using the same config and `--remote`. This fixture provides three pages of 50 files and leaves room for migrations and smoke writes within the 5,000-written-row budget. Set both preview keys as Worker secrets, set `DRIVE_SEARCH_ENABLED` to `true` (the library smoke checks name search) and set the exact workers.dev hostname, analytics beacon token and commit SHA as for the MVP preview. Run the library smoke with `DRIVE_PREVIEW_SHA` and `DRIVE_LIBRARY_FIXTURE_COUNT=150`. After recording proof, delete the lane Worker, D1 database and analytics site, then confirm removal.

The identity seam is `CoreClient.session`, which returns a trusted opaque `Member.accountId`. Wire the tagged issuer there and construct the library using that ID. Transfers reserve a hidden library entry before contacting storage and publish it after storage confirms completion. Rename and move preserve entry IDs and listing order. D1 updates account storage totals in the same statement as a file entry change. Before the app uses member data live, the [release evidence](drive-abuse-runbook.md) must cover the schema and bindings, and the Release Reviewer must check it.


## Name search

`DRIVE_SEARCH_ENABLED` defaults to `false` and stays off in the base and production Wrangler configs. Set it to `true` only on a lane or at the beta release. With it off, `/search`, `/api/search` and the library search box return or render nothing, for signed-in members too.

Search reads this member's D1 metadata only: `WHERE account_id = ?` on `drive_entries`, never another account's rows and never an S3 listing. It skips Trash and unfinished uploads. A query of 1 to 120 characters matches anywhere in a name. Uppercase and lowercase ASCII letters match each other. Other letters match by exact (NFC) spelling, because SQLite's `LIKE` folds ASCII case only. `%`, `_` and `\` in the query match themselves. Results are newest first and page 50 at a time with the same `before` and `after` cursor as a folder listing. Each hit carries its folder path from the member's own folders.

`GET /search` renders the empty form, and the form and the pager buttons POST `q` and the cursor to `/search`. The query rides in the POST body so the page URL, and the Cloudflare Web Analytics beacon that reads it, never carry a file-name fragment. The form works without JavaScript. `GET /api/search?q=` returns `{ query, hits, previous, next }`, each hit an entry plus `path: [{ id, name }]` from the root. A rejected query, a cursor error and a failed search show a request ID.

No migration was needed. Both statements filter on `account_id` and read through the account's existing indexes (the `drive_trash` prefix for the hits, the primary key for the path walk), so a search reads the member's entries and sorts the matches. The path statement repeats the hit query, so a search scans twice. That stays in the low milliseconds at the beta's expected library size. A test pins the plans to account-keyed index access. If a member's entry count reaches tens of thousands, add a covering `(account_id, added_at DESC, id DESC, name)` partial index and fold the path walk into the hit statement.

To measure the API on a workers.dev site, deploy the `library` environment with `DRIVE_SEARCH_ENABLED=true`, seed `tests/fixtures/library.sql`, and run `TRANSFER_TEST_URL=<origin> PREVIEW_KEY=<key> node tests/read_latency.mjs --search`. The run signs in 15 times, paced for the 20 per minute sign-in limit, and checks p95 at or below 200 ms for a cold one-hit query, a warm one-hit query and a warm 50-hit page. A cloud D1 stays under 5,000 written rows, so the cloud fixture has 150 files. `node tests/transfer_acceptance_local.mjs --read-latency` runs the same check on 1,000 entries in local workerd.

## Library transfers

The `transfers` environment uses the pinned `kofra-s3` client through a private Rust service binding. The web Worker resolves the account from the session and coordinates each upload in a Durable Object keyed by account and entry ID. Pending data consists of metadata, digests and S3 part ETags. Completed object bytes live in S3. Only completed, stored entries can be downloaded through this adapter. The web Worker authorizes the entry before using a 60-second presigned GET to stream an attachment.

S3 parts use 5 MiB chunks and files can be up to 256 MiB in this preview. A retry in the same page starts at the last acknowledged byte. To resume from another session, select **Resume upload** in the original folder and choose the original file. The browser checks the accepted chunks against their saved digests before sending the remaining bytes. An upload can be resumed for 24 hours from the initial reservation. Drive then expires the reservation and aborts the upload if it recorded the upload ID. The Core API sweeps the Drive prefix on Kofra and aborts incomplete uploads that began at least 36 hours earlier, including uploads whose initiation response was lost.

The Worker reuses matching content within one member after verifying every part. A reused object stays available until its final library reference expires. Each file retains its own name, download authorization, Trash and export entry, and full size in storage usage. Previously published files keep their original object keys until deletion. After shared objects exist, use a build with reference-aware retention for rollback. The read-only switch stops new writes while keeping downloads and exports available. If an emergency rollback requires an older build, choose one that [signs its storage requests](./production-release.md#never-go-back-to-an-unsigned-storage-client) and keep `DRIVE_LIFECYCLE_ENABLED=false` for the duration. This pauses scheduled purge, Trash, restore and export until the reference-aware build is restored.

To run the integration smoke locally, run `worker-build --release -- --locked` in `workers/api/`. From `web/`, run:

```sh
npm run build
npx --no-install wrangler deploy --config wrangler.toml --env transfers --dry-run --outdir .svelte-kit/transfer-worker
node tests/transfers_local.mjs
node tests/transfer_acceptance_local.mjs --duplicates
```

This runs both Worker bundles, D1 and the synthetic S3 double in local workerd. GitHub CI mints a short-lived GitHub App installation token to fetch the locked private dependencies. It has read-only contents access on the shared core repository.

For a workers.dev smoke, deploy `workers/telemetry/wrangler.toml` with `--env transfers` first. Create the lane's D1 database, apply its migrations, deploy the fixture S3 Worker in `tests/mock-s3/`, and deploy the API and web Workers with their `transfers` environment. The private fixture Rust Worker enables `KOFRA_TENANT_ENABLED` for this environment. Use `drive-fixtures` as `KOFRA_BUCKET`, the mock HTTPS origin as `KOFRA_ENDPOINT` and `test` as `KOFRA_REGION`. Give the fixture Worker random `MOCK_ACCESS_ID` and `MOCK_SECRET_KEY` secrets. Set the same values as `KOFRA_ACCESS_KEY_ID` and `KOFRA_SECRET_ACCESS_KEY` in the private Rust Worker so the fixture can verify requests. Configure preview keys, build revision and Web Analytics as for the library site above. Run `python3 tests/transfers_smoke.py` with `TRANSFER_TEST_URL`, `PREVIEW_KEY`, `PREVIEW_SECOND_KEY` and `TRANSFER_TEST_SHA` (the deployed `GIT_SHA`) in the environment. After recording proof, delete the web and API Workers before the Tail Worker, then delete the fixture Worker, the lane database and its Web Analytics registration.

For the post-beta transfer target, provision a fresh lane with `FIXTURE_PROFILE=reliability`, `MOCK_LANE` set to the lane key, and `KOFRA_S3_PREFIX=lanes/<key>`. Run `node tests/transfer_reliability.mjs` with the same environment. It schedules 250 uploads and 750 downloads across 10 MB and 100 MB files with distinct file contents, checks each download's SHA-256, and tests session reload, lost publication replies and Range recovery. Use `--smoke` for one file of each size. Before deleting the lane, check that each completed upload has exactly one library row with a distinct name and object key and that no reservations remain. Keep D1 writes, including migrations and indexes, below 5,000. Record the UTC window, counts by size and the verified deletion.


## Opening files in the browser

**Open** on a file row shows images, PDFs, plain text and Markdown source, audio and video at `/view/<id>` without downloading them. The page ships no client script. It loads the bytes from `/api/view/<id>`, which uses the same session, account scope, ranges and revalidation as `/api/download/<id>`, so another member's file is a 404 and a signed-out request is a 401.

- **Allow-list:** a fixed table in `web/src/lib/view.ts` maps the lower-cased final extension to its served type (PNG, JPEG, GIF, WebP, AVIF, PDF, TXT, MD, LOG, CSV, TSV, JSON, YAML, MP3, M4A, AAC, WAV, OGG, FLAC, MP4, M4V, WebM, OGV, MOV). The stored bytes never choose the type. Every other name, including HTML, SVG, XML and scripts, is sent as the existing sandboxed `attachment` download, and `/view/<id>` redirects it to `/api/download/<id>`.
- **Inline headers:** `Content-Disposition: inline`, the fixed `Content-Type`, `X-Content-Type-Options: nosniff` and a per-response `Content-Security-Policy` that starts from `default-src 'none'`. Images and text are also sandboxed and cannot be framed. Chromium will not draw its PDF viewer inside a CSP sandbox, and a sandboxed media document fails its own CORS check, so PDFs, audio and video are unsandboxed but still cannot load anything except their own media. A PDF may be framed only by the Drive viewer. The edge layer locks every non-HTML response, so `worker.ts` re-applies this policy to inline views after it runs.
- **Text:** the page reads at most 256 KiB on the server and shows it escaped in a `<pre>`. Larger files show their first 256 KiB with a notice, and a file that is not valid UTF-8 or holds a NUL byte offers the download instead. Markdown is never rendered as HTML.
- **No derivatives:** nothing is generated or stored. There are no thumbnails, converted copies or cached previews, so viewing adds no Kofra bytes.
- **Errors and RUM:** failures show a request ID like every other page, and the viewer carries the Web Analytics beacon.

The local proof is `node tests/transfers_local.mjs --view` (the storage double runs its `baseline` profile because files differ in size and it keeps no bytes, so the smoke checks types, headers, ranges and access, and unit tests cover text decoding).

The browser proof is `node tests/transfers_local.mjs --view-browser [--browsers chromium,firefox]`. The storage double's `stored` profile keeps the small synthetic files in `web/tests/fixtures/view` byte for byte (1.5 MiB per part at most, only on proof sites), and `web/tests/view_browser.mjs` uploads them and opens each in real Playwright browsers. It requires the image, PDF, text, audio and video views to render inline (pixels, text, `readyState`, `currentTime` after a seek), HTML and SVG to download without running their scripts, a PNG name holding HTML bytes to stay inert, and every error page to show a request ID. It also checks `Content-Type`, `Content-Disposition`, CSP, nosniff and Range responses for each type. Chromium runs in the new headless mode with the full build (`channel: 'chromium'`) because the headless shell has no PDF viewer. The test media is WebM and MP3 because Playwright's Chromium has no H.264 or AAC. Chromium draws its PDF viewer in a frame, so the viewer page for a PDF alone lists `frame-src 'self'`; `allowViewerSources` in `web/src/lib/view.ts` adds it.

For a workers.dev proof, dispatch the `Drive view proof site` workflow on main. It needs the `staging` environment, so it only runs from main. It builds the storage Worker from main's head and runs `python3 .github/scripts/test_drive_view_site.py` with `VIEW_PROOF_BROWSER=1`, which deploys a fresh lane (`driveview<run id>`) with synthetic files only, opens them in Chromium and Firefox, uploads the screenshots and `summary.json` as an artifact and deletes the Workers and D1 database. Without `VIEW_PROOF_BROWSER` the same script runs the HTTP smoke (`web/tests/view_smoke.py`) against filler bytes. The script takes the Cloudflare staging credential, `WORKERS_DEV_SUBDOMAIN`, `TEST_SITE_KEY` (`driveview` plus a suffix), `TEST_HEAD_SHA` and `CF_WEB_ANALYTICS_TOKEN`.

## Synthetic beta limits

`BETA_LIMITS_ENABLED` defaults to false. The beta proof enables it on both Workers in the isolated library preview. The synthetic library preview reads `BETA_INVITE_CAP` and `BETA_MAX_FILE_BYTES`. The private Rust Worker resolves the free evaluation from `BETA_BILLING_CATALOG` using the tagged shared billing API. The launch plan starts at 20 invitations and 5 decimal GB per member. The smoke uses one seat to exercise concurrent enrollment and a configurable file cap of 250,000,000 bytes.

A redeemed preview invitation consumes one seat for the account across sessions. Pending bytes reduce available storage as soon as the upload starts. Publishing moves the reservation into retained bytes in the same D1 write. Failed initiation releases the reservation immediately. Interrupted parts remain resumable for 24 hours, and an abort or expiry returns the space once storage deletion succeeds. Cleanup retries after a storage or database failure.

CI runs the beta smoke in local workerd. Run `node tests/transfers_local.mjs --beta` from `web/` after building the local transfer bundles. The test seeds synthetic retained bytes near 5 GB so it can prove quota saturation without sending gigabytes of fixture data.

For workers.dev acceptance, build both Workers from the exact PR head. Pick a fresh `TEST_SITE_KEY` beginning with `drivebetalimit` and register Web Analytics for `ts-riaklo-<TEST_SITE_KEY>-web.<WORKERS_DEV_SUBDOMAIN>.workers.dev`. Run `python3 .github/scripts/test_drive_beta_site.py` from the repository root with the staging Cloudflare credentials, those two variables, the commit SHA in `TEST_HEAD_SHA`, and the registration's beacon token in `CF_WEB_ANALYTICS_TOKEN`. The harness exercises the site and deletes its Workers and D1 database. Delete the Web Analytics registration after the test.

## Trash, export and closed workspaces

The synthetic `lifecycle` environment uses the same private storage service and adds a scheduled retention sweep. Deploy the Tail Worker with `--env lifecycle` before the API and web Workers. Apply all D1 migrations and set a random URL-safe 32-byte `DRIVE_EXPORT_KEY` as a Worker secret. Configure the exact workers.dev test hostname, preview keys and Web Analytics as above. The lifecycle mock uses `MOCK_LANE=drivetrashexport` and its own Worker and Durable Objects.

Trash shows the deletion deadline for each item and keeps the folder tree and storage usage until permanent deletion. Restore puts a selected root back under its original parent if available, or in My files if its parent is unavailable. A conflicting name must be resolved before restore. An unfinished upload must be completed or discarded before its containing folder can go to Trash.

The JSON export uses entry IDs and parent IDs to describe the tree. Follow `next` while signed in for every page and resolve each `download` path against the manifest's `origin`. These links grant access to one file each for up to 15 minutes. A fresh export issues new links. The manifest includes retained Trash and omits uncommitted uploads.

Closing a synthetic workspace is permanent and stops edits and uploads. The signed-in member can still download active files and export all retained files for 30 days. Items still in Trash at closure inherit the closure deadline. After that deadline, download and export access end. Each scheduled run deletes every entry that is due, up to 500 entries or five minutes, and confirms storage deletion before removing the final reference to each object. It ends early if storage refuses a whole batch, and the next run tries again. Each enabled run logs a request ID, its scheduled time and aggregate counts. Turning off the flag pauses scheduled deletion. Download deadlines still apply to existing closures. A minimal closure record preserves the write block while the identity still exists. Live closure must be connected to the shared account lifecycle. The [release evidence](drive-abuse-runbook.md) must cover live closure, and the Release Reviewer must check it.

After building both Workers as for transfers, run the focused integration proof from `web/`.

```sh
npx --no-install wrangler deploy --config wrangler.toml --env lifecycle --dry-run --outdir .svelte-kit/lifecycle-worker
node tests/transfers_local.mjs --lifecycle
```

On an isolated site, run `python3 tests/lifecycle_smoke.py prepare`, set only the synthetic Trash entry's timestamp more than 30 days in the past, then verify the scheduled handler removes its row and mock object. Run the `close` phase and verify the closure deadline is 30 days ahead. Backdate that deadline and wait for the cron to remove the closed member's entries and mock objects. Run the `removed` phase to verify the other member's export still matches its source. Delete the Workers, D1 database, and analytics registration afterwards.

## Share link safety

The `shares` environment enables `DRIVE_BETA_SHARES_ENABLED` only for the isolated synthetic library site. Apply all D1 migrations to a fresh test database. Use the same setup as transfers with the `driveshares` row slug, an isolated D1 database and mock S3 namespace, and the private Rust API Worker named `ts-riaklo-driveshares-api`. Set the exact test hostname, revision, preview keys and Web Analytics token. Set `DRIVE_ABUSE_OPERATOR_KEY` to a separate random 32-byte URL-safe secret. Delete the site and its resources after recording proof.

Members choose 1 hour, 24 hours, 7 days or 30 days when creating a link. The default is 24 hours. Copy the full URL at creation. Opening it exchanges the key for an HTTP-only cookie and redirects to a key-free URL before rendering HTML and Web Analytics. A folder link follows its current subtree. Moving a file out removes access through that folder link. Trash revokes links to the trashed entries. Workspace closure blocks public access. Owners can revoke current links from **Share links**, including links marked **Disabled by moderation** and file links made before `DRIVE_BETA_SHARES_ENABLED` was on.

Moderators use the [abuse inbox and operator endpoint](drive-abuse-runbook.md) for both file and folder links. One `POST /api/operator/abuse` with `{"target":"share","reportId":"<request-id>","disabled":true}` disables the reported link. Use `"target":"file"` for reports about a file to disable it across public shares, private downloads and exports. For reports about a folder itself, disable its share link. The response includes the request ID and the per-member count of distinct items with a disable in the retained moderation history or repeat-infringer records. Reports, repeated requests and re-enabling an item do not increase that count. Requests recheck the grant before opening an attachment and after S3 responds. Copies already delivered or downloads already streaming can remain with recipients.

For both current links and older file links, the browser keeps the link cookie for one hour past the scheduled expiry. Expiry, revocation and moving the shared item to Trash all block new page loads and downloads immediately. A visitor can still send a report from an already-open page. Opening the full URL of an expired or revoked link again neither restores access nor clears an existing cookie. A new visitor gets no cookie or report form when Drive confirms the link has ended. If the lookup fails, Drive preserves the existing cookie and its expiry. On a first visit it sets a one-hour retry cookie. Every request still checks the link.

A successful report from an ended link returns HTTP 404 with **Report received. This shared item is no longer available.** and a request ID. The report names a file only if the link covered it. Child safety reports have a separate per-link hourly allowance.

The extra hour applies only to the cookie. Drive must still have the share record to store a report. If the owner closes the workspace, reporting ends when the content is due for deletion, 30 days after closure. Drive deletes [reports, moderation action history and staff access records](drive-abuse-runbook.md) at 1,095 days.

Read-only mode pauses creation of new links. Existing links remain accessible until they expire, the owner revokes them, or a moderator disables them. Owners can still revoke links, visitors can still report them, and moderators can still disable them during rollback.

Run the shared local acceptance with the built Rust Worker from `workers/api/` and the SvelteKit bundle from `web/`.

```sh
npx --no-install wrangler deploy --config wrangler.toml --env shares --dry-run --outdir .svelte-kit/share-worker
node tests/transfers_local.mjs --shares
```

The local smoke checks a backdated one-hour link, then opens a short-lived link of each format with a cookie jar. After expiry it simulates a failed lookup in another tab, checks that the original cookie is unchanged, verifies that pages and downloads return 404 and matches each report receipt to its stored D1 row by request ID.

On workers.dev, use `python3 tests/share_smoke.py prepare` with the transfer smoke environment and the moderator secret. The smoke writes an isolated expiry fixture to the ignored `.svelte-kit/` directory. Backdate that synthetic link's `created_at` and `expires_at` in the lane D1, then run `python3 tests/share_smoke.py expired` with the same environment. Remove the local fixture files with the test site.

Before live member data enters the feature, the [release evidence](drive-abuse-runbook.md) must cover the share data, anonymous reports, moderation retention and observability, and the Release Reviewer must check it. Keep the release and production flag off until that gate.

## Paid pilot

`DRIVE_PAID_PILOT_ENABLED` defaults to `false`. For acceptance, enable it only on a fresh HTTPS workers.dev lane with beta limits, lifecycle, and export configured. Leave public sharing and abuse controls disabled on that lane. The synthetic operator interface targets only the ordinary preview fixtures. Bind the isolated Core billing Worker as the `CORE_BILLING` service and set `CORE_BILLING_ORIGIN` to its HTTPS origin on the same workers.dev subdomain. Build that Worker from the merged Core entitlement API revision `004bc9c0331af3d8a15400c3bcde30bcce58d91b` ([Core PR #9](https://github.com/TogetherWeOwn/riaklo/pull/9)).

Bind two distinct synthetic Core access tokens as `CORE_BILLING_FIRST_TOKEN` and `CORE_BILLING_SECOND_TOKEN`, in the same order as the preview keys. Keep them in Worker secrets. In the isolated Core D1 database, seed the two synthetic accounts and auth sessions, then seed the hashed fixture tokens in `access_tokens` with an expiry that covers the acceptance run. Core checks that both the token and its session are current. Use small upload fixtures so part requests and entitlement reads stay within the billing rate limit configured on the Core lane. Drive obtains the opaque account ID and current access from `GET /billing/v1/entitlements`. It keeps the existing invitation cap, per-file cap, and atomic reservations, using the Core storage allowance in place of the evaluation allowance.

Start with an unpaid fixture to verify that sign-in reaches the plan page and consumes no workspace seat. Use **Upgrade** to start Core's Stripe test checkout. After payment, open the workspace, upload a fixture, and check remaining storage with both retained and reserved bytes. Replay the Stripe event and check that the Core projection, Drive seat count, and available bytes stay the same. Downgrade to a plan without Drive, then cancel. After each change, verify that uploads are refused and the enrolled member can still download and export the original bytes. Delete the Workers, databases, Web Analytics registrations, and Stripe test resources after recording proof.

## Shared sign-in and account closure

Use the row's own workers.dev site for both Workers. Apply the core and
Drive migrations to their separate databases. Register the Drive web origin
plus `/auth/callback` as a core OIDC public client with `allow_refresh: true`.
Set the Drive web Worker's `DRIVE_CORE_ISSUER`, `DRIVE_CORE_APP_ORIGIN`, and
`DRIVE_CORE_CLIENT_ID` to those exact origins and client ID. Bind
`DRIVE_CORE_SESSIONS` to the `CoreSession` Durable Object and set
`DRIVE_CORE_CLOSURE_KEY` to the client-specific consumer key from core's closure
key secret. Enable `DRIVE_CORE_SSO_ENABLED` and `DRIVE_LIFECYCLE_ENABLED`.
Keep the synthetic paid-pilot adapter off on this site.
On the issuer, enable `ACCOUNT_CLOSURE_REQUESTS_ENABLED`. Set both test
cron schedules to `* * * * *` for the rehearsal.

### Drive invitations

Bind an independent `DRIVE_INVITE_OPERATOR_KEY` Worker secret with at least
32 random bytes, encoded as base64url. Put `/api/operator/invites` behind the
staff-only Cloudflare Access application (`DRIVE_STAFF_ACCESS_ISSUER` and
`DRIVE_STAFF_ACCESS_AUD`) so every issue and revoke requires a personal staff
sign-in and records the actor in `drive_invite_audit` (purged at 1,095 days,
with no code, email or member account ID). Use the operator bearer key and
Access token with `POST /api/operator/invites` and a JSON body containing
`expiresInSeconds`
(an integer from 1 to 2,592,000). The 201 response includes the invitation
`id`, its one-time `code`, an `expiresAt` Unix timestamp in seconds, and a
request ID. Share the code privately with the intended participant. Keep
the ID for revocation. Send `DELETE /api/operator/invites` with that ID in
the JSON body to revoke an unredeemed code. The scheduled job removes unused
codes after expiry or revocation. Include the optional `recipientAccountId`
(opaque Core account ID) to restrict a pending invitation to that account.
Account purge deletes its redeemed and assigned pending invitations.
Use account moderation to disable an enrolled member's access.
A disabled account still occupies its seat until purge.

First-time participants paste the code into the Drive sign-in form and
continue through Core. Returning members can sign in without a code.
Core sign-in has a fixed limit of 20 occupied seats. A paused or full cohort
leaves valid unused codes available for a later attempt before expiry.
Only redeemed invitations grant seats. Old preview enrollment rows do
not grant shared Core accounts access. Codes are stored as hashes.
Purging a Core account clears the invitation's account ID and frees its
seat. The spent invitation remains unusable.

On the test site, verify the operator endpoint refuses requests without
its bearer key. Try signing in with a synthetic Core account before
issuing invitations, then verify expiry, revocation and reuse
refusals. Fill all 20 seats and test a 21st valid invitation. Check the
refusal reason and request ID on the callback page. Purge one member,
then confirm a sign-in without a code still fails with an open seat.
Confirm the unused invitation from the capacity refusal can now take the
open seat. Before live member data is handled, the
[release evidence](drive-abuse-runbook.md) must cover production activation and
invitation retention, and the Release Reviewer must check it.

Use two invited synthetic accounts and a separate browser context for each.
Sign into Drive through the issuer. Create a distinguishable workspace in each account
and verify the other account cannot find its entries. From Trash and export,
follow **Close your account** and confirm on the issuer. Check that the
Drive export deadline is 30 days from the request, writes are rejected, and
the export can still be downloaded. In the isolated core D1 database, move
the synthetic deadlines to the past and wait for both cron jobs. Check that
the issuer rejects the closed accounts, expired exports fail, Drive removes
both accounts' entries, and the delivery queue is empty. Record the request
IDs and exact deployed commit SHAs, then sweep the Workers and databases and
verify their absence. The storage API's synthetic S3 fixture can exercise
deletion until Drive-scoped Kofra staging access is available.

Production sign-in and closure flags are off. Keep the closure consumer and
cron running for initiated closures if new closure requests are paused.
Moderation reports, actions and the shares that reports reference follow their
own retention policy. Account closure preserves those records so open reports
remain available to moderators. The closure record of a purged Core account keeps
only the account ID, with its deletion date set to `0`. Before live handling of member data, the
[release evidence](drive-abuse-runbook.md) must cover that handling, including
moderation retention, the closure tombstone and the app session's maximum
seven-day lifetime. The Release Reviewer must check it.
