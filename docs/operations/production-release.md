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

Before public launch with live member data, also replace the three legal
variables in `TogetherWeOwn/riaklo` (`src/lib/server/legal/config.json`):
`LEGAL_EFFECTIVE_DATE`, `ABUSE_EMAIL`, and `DMCA_AGENT` (see
[drive-abuse-runbook.md](./drive-abuse-runbook.md#pre-launch-legal-values-and-provider-checks)).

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

### Never go back to an unsigned storage client

Workers adds a `cache-control` header to storage requests, and Kofra refuses it
unless the client signed it. With storage on, a build with an unsigned client
still deploys green, and then every upload and download fails. The deploy runs no
smoke, so it does not notice. The `kofra-s3-v0.1.0` tag is unsigned.

Do not merge a revert that moves the `kofra-s3` pin back, do not pin a core commit
that dropped the signing, do not go back to the old `.presign_get(` call in the
storage API, and do not promote an older Worker version built with any of these.

Uploads and deletes are ordinary requests, which the core client signs and sends
itself. A download also needs three parts that match. The core client signs
`no-store`, Drive's storage API asks for that signature, and Drive's web Worker
sends the header. If one is missing, Kofra refuses the download. Check all of it at
the exact commit you would release or roll back to. For a rollback, that is the full
commit both versions name in `GIT_SHA`.

- **Pinned core client.** Run this in the Drive checkout. It must print one entry
  whose `source` is TogetherWeOwn/riaklo. The core commit is the 40 characters after
  `#`.

  ```sh
  git grep -A 2 'name = "kofra-s3"' <drive-commit> -- Cargo.lock
  ```
- **Drive uses that client.** Run this in the Drive checkout. It must print live
  code that calls `Client::new(` in a file that imports `Client` and
  `WorkersTransport` from `kofra_s3`, and that makes every upload and delete call on
  that client. The only `presign` call must be `.presign_get_no_store(`.

  ```sh
  git grep -n -A 1 -E 'use kofra_s3|Client::new|presign|\.client\b' <drive-commit> -- workers/api/src
  ```
- **Ordinary requests.** Run both in a checkout of TogetherWeOwn/riaklo. The first
  must print one function, and these steps must always run, in this order. It sets
  `header::CACHE_CONTROL` to `NO_STORE` on `request`, `signing::sign_request(` signs
  that `request`, and `.transport` sends that same `request`. A header set after the
  signing is unsigned. The second must print `NO_STORE` as `"no-store"` and a
  `self.send(` call after every `pub async fn`. Otherwise an operation can skip the
  first function.

  ```sh
  git show <core-commit>:crates/kofra-s3/src/lib.rs | sed -n '/async fn send(/,/^    }/p'
  git grep -n -E 'const NO_STORE|pub async fn |self\.send\(' <core-commit> -- crates/kofra-s3/src/lib.rs
  ```
- **Download signature.** Run this in the same core checkout. It must print the
  function with `Some(NO_STORE)` in its body.

  ```sh
  git grep -A 6 'pub fn presign_get_no_store(' <core-commit> -- crates/kofra-s3/src/lib.rs
  ```
- **Storage API.** Run this in the Drive checkout. It prints the live download path,
  which must call `.presign_get_no_store(`. A `.presign_get(` call there is
  unsigned.

  ```sh
  git grep -A 3 '(Method::Get, None)' <drive-commit> -- workers/api/src/storage.rs
  ```
- **Web header.** Run this in the Drive checkout. It must print the header and the
  `fetch(url` call that sends those `headers`.

  ```sh
  git grep -A 2 "'cache-control': 'no-store'" <drive-commit> -- web/src/lib/server/storage.ts
  ```

The commit passes only when every check does. A function name or a comment proves
nothing. No output, an error, another call, a line that is commented out or a result
you cannot read clearly is a failure. Do not release that commit or roll back to it.

### Fix forward

Prefer this while members can still work. Merge the fix, or a revert that leaves
the storage client alone and passes every check above. The deploy rebuilds both
Workers from that commit. To redeploy the current commit without a merge, run
`deploy-production.yml` from `main` (`workflow_dispatch`).

### Before you withdraw or roll back

Both take Drive away from every member, including those who can still work. Change
nothing until the release thread holds both of these for this release:

- **Evidence that it harms members now**, such as uploads or downloads that fail,
  lost files, or a file shown to the wrong person. Record request IDs from Logs or
  Traces, or the same failure reproduced on the production site with a test
  account. Never record member content.
- **The Release Reviewer's approval of the exact step**, either to withdraw this
  release or to roll it back to a named pair. Approval of one does not cover the
  other.

Missing or unclear history is not evidence of harm. That includes an incomplete
release record, a failed, cancelled or missing deploy run, a version without
`GIT_SHA`, and a version list that shows no earlier release. If that is all you
have, leave the hostname, Mail saves, both Workers and `DRIVE_CORE_PROD_LIVE` as
they are, and give what you found to the Release Reviewer.

With both recorded, and for a rollback only once step 1 below has found the pair,
set `DRIVE_CORE_PROD_LIVE` to `false` and wait for any running deploy to end.
Otherwise the next merge puts `main` back. Keep both Workers, their versions and
D1.

Riaklo Mail saves files through a service binding, so a detached hostname does not
stop it. If `DRIVE_MAIL_SAVE_ENABLED` is `true`, release it as `false` before you
turn releases off, and roll back only to a web version that also has it off.

### Withdraw a first release

Do this only with the evidence and approval above, and only when leaving the
release up until the fix lands is worse for members than taking it down. Being a
first release is not a reason to withdraw, and finding no earlier pair does not
prove that this is one.

The first release with the signed client has no earlier pair to go back to. The
deploy attaches no hostname, so if none was attached by hand nothing is public.
Otherwise detach the public hostname from the web Worker in the Cloudflare
dashboard (Workers → riaklo-drive-web → Domains) and read back that the mapping is
gone.

Then fix forward. Merge the fix, set `DRIVE_CORE_PROD_LIVE` to `true`, run
`deploy-production.yml` from `main`, check both Workers as in step 4 below, and
attach the hostname again.

### Roll the web and API Workers back as a pair

Do this only when members cannot work, the fix has to wait, and you have the
evidence and approval above.

1. Find the last good version of each Worker in the release record or with
   `versions list`. In the JSON, `GIT_SHA` names the commit it was built from. Both
   versions must name the same commit, and that commit must pass every check above.
   A missing, mismatched or unclear result fails it. If you do not find such a pair,
   stop here and change nothing. That is not a reason to withdraw.

   ```sh
   npx wrangler versions list --name riaklo-drive-web
   npx wrangler versions view <version-id> --name riaklo-drive-web --json
   npx wrangler versions list --name riaklo-drive
   npx wrangler versions view <version-id> --name riaklo-drive --json
   ```
2. Detach the hostname as for a first release and wait until it no longer answers.
   The Workers change one after the other, and members must not reach a mixed
   pair.
3. Roll both back.

   ```sh
   npx wrangler rollback <api-version-id> --name riaklo-drive
   npx wrangler rollback <web-version-id> --name riaklo-drive-web
   ```
4. Run `npx wrangler deployments list --name <worker>` for both and check that the
   newest deployment serves the chosen version at 100%.
5. Attach the hostname to `riaklo-drive-web` again. `/health` must answer with
   that commit. It covers only the web Worker, so rely on step 1 for the API. If
   it keeps answering with an error or another commit, detach it again under the
   same approval and fix forward.
6. Keep `DRIVE_CORE_PROD_LIVE` at `false` until the fix is on `main`, because the
   next deploy ships `main`.

Migrations only add, so an earlier pair runs on the current D1 schema. Record the
run URL and the version IDs you left and restored in the release thread.
