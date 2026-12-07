# Production release

Drive production is dormant. Leave the protected production environment's
`DRIVE_CORE_PROD_LIVE` variable unset or set to anything other than `true`.
Set it to `true` only after the shared core release (CORE-PROD) is live and
recorded in the release thread. Storage (`KOFRA_TENANT_ENABLED`), retention
(`DRIVE_LIFECYCLE_ENABLED`) and shared sign-in (`DRIVE_CORE_SSO_ENABLED`) stay
`false` in the checked-in production configuration. `deploy_drive.py production`
refuses to deploy if any of them is switched on. Turning them on needs the
protected beta release, reviewed live bindings and the Privacy & Legal checks
named in [drive-preview.md](./drive-preview.md),
[drive-abuse-runbook.md](./drive-abuse-runbook.md) and
[drive-reliability.md](./drive-reliability.md).

## Synthetic verification

The nightly release (see [03_release.md](./03_release.md)) is the staging step.
Its `Deploy to staging` job runs `scripts/release-deploy.sh staging`. That builds
the same bundle CI checks (`scripts/build-release-bundle.sh`) and calls
`deploy_drive.py test` on a fresh `drivenightly<run>` lane in the `staging`
environment. The lane gets its own workers.dev Workers and D1 database. The
script checks health, request IDs, the HTML routes and the Web Analytics beacon,
then deletes the Workers and database.

If a run is interrupted, use the staging credential and
`python3 .github/scripts/test_site_sweep.py --project riaklo --key-prefix drive --only ts-riaklo-<site-key> --idle-hours 0 --max-hours 0 --apply`.
The hourly `test-site-sweep.yml` also removes stale `drive*` lanes.

## Production environment

Protect the `production` GitHub environment so it admits only `main` and `v*`
tags. Before the first live release it needs:

- secrets `CLOUDFLARE_API_TOKEN` and `CF_WEB_ANALYTICS_TOKEN` (the registered
  manual Web Analytics token for the production hostname);
- `CLOUDFLARE_ACCOUNT_ID` as a secret or variable (the release reads the secret
  first, then the variable);
- variables `DRIVE_PRODUCTION_D1_ID` (the existing database named in the web
  Wrangler configuration) and `DRIVE_CORE_PROD_LIVE=true`.

A stable release promotes the commit of the latest nightly: dispatch **Release**
on `main` with `channel=stable`, or push a `vX.Y.Z` tag, once the release record
below is complete. Its `Deploy to production` job runs
`scripts/release-deploy.sh production`. That rebuilds the bundle from the
nightly's commit and runs `deploy_drive.py production`. The script checks that
it runs from `release.yml` on `main` or a stable tag at `RELEASE_SHA`, that
`DRIVE_CORE_PROD_LIVE=true`, and that the D1 database name matches. It then
applies migrations and deploys the telemetry, storage API and web Workers in
that order. Confirm health, the public pages, forced errors, RUM, Logs and
Traces, and watch request errors for at least 30 minutes.

## Release record (§2 step 8)

The old `drive-release.yml` asked for a green CI run ID, a staging run ID and a
T3 release-thread link as dispatch inputs, and matched the staged artifact's
SHA-256. The nightly-to-stable promotion replaces those inputs. Keep the same
evidence in the release thread before dispatching stable:

- **8a** Main SHA, the nightly tag it shipped as, green CI run and tier review links
- **8b** The nightly's successful staging run, smoke output, and cleanup readback
- **8c** Verified bindings, CORE-PROD evidence and Privacy & Legal decisions
- **8d** Previous web and API version IDs and the D1 snapshot or empty-database proof
- **8e** Fresh release reviewer approval and thread link
- **8f** Release workflow run URL, production smoke evidence, and observation start and end times

## Rollback

To withdraw a bad release, cancel any running production deploy, then
redeploy the previous stable release through the release workflow: re-run that
tag's `Release` run (`gh run rerun <run-id> -R TogetherWeOwn/riaklo-drive`). It
rebuilds the tagged commit and deploys the telemetry, storage and web Workers
together through the protected `production` environment. Agents may start it
themselves. Check first that the older release still works with the current D1
schema. GitHub allows a re-run for 30 days after the original run; after that,
revert the web and API source together on `main` and release the revert as a
new stable tag. For a first release, which has no previous stable release,
detach the public hostname from the web Worker in the Cloudflare dashboard and
read back that the mapping is gone. Record the re-run URL, the previous version
IDs from 8d and the production smoke in the release record.
