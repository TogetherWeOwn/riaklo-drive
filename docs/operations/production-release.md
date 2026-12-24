# Production release

Drive production is dormant. To hold it, leave the `production` environment's
`DRIVE_CORE_PROD_LIVE` variable unset or set it to `false`. Each run of
`deploy-production.yml` then skips the deploy job and says why in the
`Production hold` job. It records no deployment and posts no
`deploy / production` status. Any value other than `true` or `false`, such as
`True`, fails the run.

Set it to `true` only after the shared core release (CORE-PROD) is live and
recorded in the release thread. Storage (`KOFRA_TENANT_ENABLED`), retention
(`DRIVE_LIFECYCLE_ENABLED`), abuse handling (`DRIVE_ABUSE_ENABLED`) and shared
sign-in (`DRIVE_CORE_SSO_ENABLED`) stay `false` in the checked-in production
configuration. `deploy_drive.py production` refuses to deploy if any of them is
switched on. Turning them on needs the
beta release, reviewed live bindings, the release evidence required by
[drive-abuse-runbook.md](./drive-abuse-runbook.md), and evidence for every
check that [drive-preview.md](./drive-preview.md) and
[drive-reliability.md](./drive-reliability.md) require before live member
data. The Release Reviewer checks this evidence. The release does not need a
personal Privacy & Legal pass.

## Previews

A same-repository PR labeled `preview` deploys to its own workers.dev site,
`ts-riaklo-drivepr<N>`, with its own D1 database and rate limits and with every
feature flag off ([03_release.md](./03_release.md)). The deploy stops if a production
setting has no isolated preview value.
The deploy ships the bundle CI built, checks health, request IDs, the HTML routes
and the Web Analytics beacon, and keeps the site until the label is removed or
the PR closes (`deploy_drive.py test --keep-site`). Without `--keep-site`
the script deletes its Workers and database after the smoke.

If a site outlives its PR, use the staging credential and
`python3 .github/scripts/test_site_sweep.py --project riaklo --only ts-riaklo-<site-key> --delete-site --apply`.
The hourly `test-site-sweep.yml` also removes stale `drive*` lanes.

## Production environment

The `production` GitHub environment admits only `main`, with no reviewers or
wait timer. Before the first live deploy it needs:

- secrets `CLOUDFLARE_API_TOKEN` and `CF_WEB_ANALYTICS_TOKEN` (the registered
  manual Web Analytics token for the production hostname);
- `CLOUDFLARE_ACCOUNT_ID` as a secret or variable (the deploy reads the secret
  first, then the variable);
- variables `DRIVE_PRODUCTION_D1_ID` (the existing database named in the web
  Wrangler configuration) and `DRIVE_CORE_PROD_LIVE=true`.

Every merge to `main` then runs `scripts/release-deploy.sh`. That builds the
bundle and runs `deploy_drive.py production`. The script checks that it runs
from `deploy-production.yml` on `main` at the commit it checked out, that
`DRIVE_CORE_PROD_LIVE=true`, and that the D1 database name matches. It then
applies migrations and deploys the telemetry, storage API and web Workers in
that order. Confirm health, the public pages, forced errors, RUM, Logs and
Traces, and watch request errors for at least 30 minutes.

## Before turning the flag on

Record in the release thread: the main SHA and green CI run, verified bindings,
CORE-PROD evidence, the [release evidence](./drive-abuse-runbook.md) and the
Release Reviewer's verdict on it, the previous web and API version IDs, and
the D1 snapshot or empty-database proof. Set
`DRIVE_CORE_PROD_LIVE=true` only after that, and keep the production smoke
evidence and the observation start and end times with it.

## Rollback

Merge a revert of the bad change, or run `deploy-production.yml` from `main`
(`workflow_dispatch`) to redeploy the current commit. Check first that the
previous release still works with the current D1 schema; migrations are
add-only for that reason. For a first release, which has nothing to roll back
to, detach the public hostname from the web Worker in the Cloudflare dashboard
and read back that the mapping is gone. Record the run URL and the previous
version IDs in the release thread.
