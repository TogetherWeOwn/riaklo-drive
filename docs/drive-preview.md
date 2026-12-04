# Drive MVP preview

The app is a SvelteKit Worker in `web/`. The Rust API scaffold still serves its health endpoint. The web Worker reads the product name from `APP_NAME`.

## Local smoke

1. Run `npm ci` and `npm run build` inside `web/`.
2. Put a random preview key of at least 16 characters in the ignored `.dev.vars.test` file as `PREVIEW_KEY`. Use a throwaway key and synthetic files.
3. Run `npm run worker:dev -- --env test --ip 127.0.0.1 --var PREVIEW_HOST:127.0.0.1`. For the local RUM markup check, add `--var CF_WEB_ANALYTICS_TOKEN:00000000000000000000000000000000`.
4. Run `python3 tests/smoke.py <local-origin>` with the same key in `DRIVE_PREVIEW_KEY`. The smoke checks folder operations, a multipart transfer, the downloaded bytes, quota, user-visible request IDs and RUM markup.

## Cloudflare test site

Use the `test` environment in `web/wrangler.toml`, which uses a Drive-owned row slug and has workers.dev enabled with empty routes. The hourly sweep targets Drive row slugs beginning with `drive`. Register a manual Cloudflare Web Analytics site for the test hostname. Bind its beacon token as `CF_WEB_ANALYTICS_TOKEN`, set `PREVIEW_HOST` to the exact test hostname and set `GIT_SHA` to the tested commit. Pass a random `PREVIEW_KEY` as a Worker secret. Run the same smoke with `DRIVE_PREVIEW_SHA` set, then delete the test Worker and its analytics site.

The preview Durable Object holds a separate synthetic workspace per session. Signing out clears it immediately, and a one-hour alarm removes expired workspaces. Files are limited to 8 MiB each and 16 MiB per workspace. The browser retries from the first unacknowledged part while the page remains open. Pending uploads stay visible and can be discarded after reload.

## Shared core integration

`CoreClient` defines sign-in and session resolution. `CoreFilesClient` defines file metadata, quota, multipart operations and download URLs. The member adapter needs the shared issuer's sign-in and session endpoints, Drive metadata and quota persistence, and authorized file operations backed by the tagged core Kofra S3 client. The shared core's S3 tag supplies the storage library. The observed core HTTP API supplies only health.

A preview key is accepted only with the preview binding, secret and exact test hostname configured together. The default Worker has no preview binding. Keep preview storage synthetic. Privacy & Legal review is required before the live release handles member files.

## D1 library preview

The `library` Worker environment uses D1 for metadata and a Durable Object for short-lived synthetic sign-in sessions. The two preview keys map to distinct opaque account IDs. Signing out clears the session. Metadata remains available to the same account on its next sign-in. The library stores names, folder relationships, file sizes and timestamps. Transfer endpoints belong to the separate MVP preview until the Kofra-backed transfer adapter is wired.

For local verification, build the web app, then run these commands from `web/` with a fresh local D1 database.

```sh
npx wrangler d1 migrations apply DRIVE_LIBRARY --env library --local
npx wrangler d1 execute DRIVE_LIBRARY --env library --local --file tests/fixtures/library.sql
npm run worker:dev -- --env library --ip 127.0.0.1 --var PREVIEW_HOST:127.0.0.1 --var CF_WEB_ANALYTICS_TOKEN:00000000000000000000000000000000
```

Set distinct random `PREVIEW_KEY` and `PREVIEW_SECOND_KEY` values between 16 and 128 characters in the ignored `.dev.vars.library` file before starting the Worker. Run `python3 tests/library_smoke.py http://127.0.0.1:8787` with those values in `DRIVE_PREVIEW_KEY` and `DRIVE_PREVIEW_SECOND_KEY`.

For a Cloudflare test site, create the lane's D1 database and put its assigned ID in an untracked copy of the Wrangler config. Keep `workers_dev = true` and `routes = []`. Apply the migration and synthetic fixture using the same config and `--remote`. Set both preview keys as Worker secrets and set the exact workers.dev hostname, analytics beacon token and commit SHA as for the MVP preview. Run the library smoke with `DRIVE_PREVIEW_SHA` set. After recording proof, delete the lane Worker, D1 database and analytics site, then confirm removal.

The identity seam is `CoreClient.session`, which returns a trusted opaque `Member.accountId`. Wire the tagged issuer there and construct the library using that ID. The transfer adapter can call `Library.recordFile` with a stable entry ID after confirming object storage. Rename and move preserve entry IDs and listing order. D1 updates account storage totals in the same statement as a file entry change. The schema and bindings require Privacy & Legal review before the app uses member data live.
