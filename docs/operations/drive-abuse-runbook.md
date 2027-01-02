# Drive abuse response

Apply all D1 migrations, including `0005_abuse.sql` and `0015_abuse_escalation.sql`, to every library, transfer, and lifecycle database before deploying the Worker. Existing disables continue to apply when the flag is off. Keep `DRIVE_ABUSE_ENABLED=false` outside an isolated synthetic preview. In that preview, configure a distinct `DRIVE_ABUSE_OPERATOR_KEY` Worker secret, an operator-controlled HTTPS endpoint in `DRIVE_ABUSE_NOTIFY_URL`, and its bearer secret in `DRIVE_ABUSE_NOTIFY_KEY`. Optionally set `DRIVE_MEMBER_NOTICE_URL` and `DRIVE_MEMBER_NOTICE_KEY` to deliver member moderation notices to Core. Schedule the Worker every minute. Each endpoint receives its event payload and deduplicates by the `Idempotency-Key` header. Failed deliveries remain in D1 for retry. Query Workers Logs for `drive_abuse_notification_failed` or `drive_member_notice_failed` and check the inbox if delivery stalls.

The operator key is shared, so it does not say who acted. On every site except the synthetic preview, staff must also sign in as themselves. Put `/api/operator/abuse` behind a staff-only Cloudflare Access application, and set its team issuer in `DRIVE_STAFF_ACCESS_ISSUER` and its audience in `DRIVE_STAFF_ACCESS_AUD`. Drive checks the Access token itself. Without a valid personal sign-in, the endpoint returns 404 even with the key, and service tokens are refused.

`drive_staff_access` records each report that a staff member opens or acts on, with their Access subject, the request ID and the time. Direct escalations without a `reportId` are recorded in `drive_staff_access` with `report_id = NULL`. The record commits with the read, so Drive shows no report that it could not record. A search that finds nothing and a request that changes nothing are recorded too. Use this endpoint for routine access. Reads made directly in the D1 dashboard leave no record here.

For direct escalation without a `reportId` (including real Core account IDs), send `POST /api/operator/abuse` with `target`, `accountId`, `id`, and `disabled: true`. On `target: "file"`, pass `"preserve": true` to place an evidence preservation hold in `drive_preservation_holds`. Held files and their storage objects stay protected from both 30-day Trash deletion and account closure purge until staff lift the hold with `"preserve": false`. While a held file remains, Core account closure purge stays unacknowledged.

Each state-changing moderation action queues a row in `drive_member_notices` unless the linked report's `reason` is `"child-safety"` or `"notifyMember": false` is supplied. Disabled files also display **Disabled by moderation** to the owner in My files and on Share links. When `DRIVE_MEMBER_NOTICE_URL` and `DRIVE_MEMBER_NOTICE_KEY` are configured, the scheduled Worker delivers `{ event: "drive_member_notice", requestId, accountId, target, targetId, disabled }` with `Idempotency-Key: <requestId>` and no filename, content or bearer link.

1. Look up the notification or visitor's request ID using `GET /api/operator/abuse?report=<request-id>` with the operator bearer credential. A request without the query lists the latest 50 reports. Record the request ID, time, report category, and affected IDs in the restricted incident record. Treat the category as a report from a visitor.
2. Disable access with `POST /api/operator/abuse` and JSON fields `target`, `accountId`, `id`, and `disabled: true`. Use the reported share ID for `share`, the file ID for `file`, and the account ID for both fields for `account`. To act directly on a report, supply its request ID as `reportId` in place of `accountId` and `id`. A folder report can disable its link, while a report about a file inside a folder can also disable the file. Use share scope to invalidate one link and file scope to take down content. File scope blocks owner downloads, export downloads, and all public links for the file, including new ones. An account disable blocks Drive sign-in, existing Drive sessions, exports, and its public shares. Verify with a new request and record the action's request ID. The audit rows in `drive_abuse_actions` record the target, transition, staff member, time, and request ID. A duplicate state request makes no extra transition. The response includes `repeatInfringerCount`, the number of distinct items with a file or share disable in the member’s retained moderation history or repeat-infringer records. History is purged at 1,095 days. A repeat-infringer record is made when you disable a file or share with the `reportId` of a copyright report. Use that `reportId` even if the item is already disabled. Active restrictions stay enforced until lifted or their target is purged.
3. For suspected child sexual exploitation, disable access immediately and escalate to the designated Privacy & Legal Officer on call. Ask them to direct preservation in Kofra and the authorized operator's report to the [NCMEC CyberTipline](https://www.missingkids.org/gethelpnow/cybertipline) without delay. Record the escalation time, reporting decision, and CyberTipline confirmation in the restricted incident record. Keep the original in Kofra. Keep media, screenshots, downloads, and bearer links out of emails, tickets, chat, logs, and the notification. Contact Privacy & Legal before any scheduled deletion could remove evidence.
4. After the incident lead authorizes restoration, send the same target with `disabled: false`, verify the change, and record its request ID. The other disable scopes, revocation, expiry, and closure still apply. Moving a file to Trash permanently revokes its links. In-flight downloads that already started can finish.

The preview records one synthetic identity, `preview-operator`. Production release requires evidence for member-data handling, report retention, observability, and the escalation procedure. The release pull request must show that the published text describes what the feature does with data, that promised deletion works, and that platform terms are met. The Release Reviewer checks this evidence. The owner decides the copyright agent and DMCA counter-notice and repeat-infringer terms.


Drive deletes content reports, moderation action history, staff access records,
member notices and invitation audit records once the records are 1,095 days old.
Active restrictions keep only the enforcement scope, account and target IDs.
Removing the underlying file or share, purging the account or lifting the
restriction removes that state.

A repeat-infringer record holds only the account and item IDs. It survives the
moderation history purge, file deletion, account purge and a lifted
restriction. Drive deletes it three calendar years after the account closed.
Core must send that date as `account_closed_at` with each closure delivery
([contract](https://github.com/TogetherWeOwn/riaklo/issues/113)). Without the date,
Drive keeps the record, leaves the purge unacknowledged so that Core sends it
again, and fails the scheduled run. Do not turn on lifecycle and abuse handling
together until Core sends the date.

### Restoring an older Drive database

Before restoring D1 to an earlier point-in-time snapshot, export every row of
`drive_repeat_infringements` where `account_closed_at IS NOT NULL` from the
current database. After restoring the snapshot and before resuming closure
polling, reapply those saved `account_closed_at` values by `(account_id, item_id)`
where `account_closed_at IS NULL`. Never derive `account_closed_at` from
`delete_after`. Without the saved dates, Core's post-purge redelivery omits
`account_closed_at`, so Drive holds the purge unacknowledged until the dates are
reapplied.

### Pre-launch legal values and provider checks

The owning project (`TogetherWeOwn/riaklo`, `src/lib/server/legal/config.json`)
keeps these three legal fields `null` until real launch values replace the
synthetic placeholders used in `src/lib/server/legal/preview.json`:

| Variable | Synthetic placeholder (pre-launch only) | Production requirement |
| --- | --- | --- |
| `LEGAL_EFFECTIVE_DATE` | `2026-01-01` | Publication date (`YYYY-MM-DD`) |
| `ABUSE_EMAIL` | `abuse@example.test` | Live monitored abuse contact |
| `DMCA_AGENT` | `Synthetic copyright agent, abuse@example.test` | Designated copyright agent name and contact |

Cloudflare Workers Logs and Traces are configured in `web/wrangler.toml` with
`invocation_logs = false`, `redact_query_string = true`, and loopback
`RequestLog` (no inbound URLs or member identifiers). Cloudflare retains
detailed Workers Logs/Traces and Web Analytics for 7 days. Before enabling
`DRIVE_ABUSE_ENABLED=true` or `DRIVE_CORE_PROD_LIVE=true` on production:

1. Replace the three legal variables above in `TogetherWeOwn/riaklo`.
2. Provision the staff-only Cloudflare Access application and set
   `DRIVE_STAFF_ACCESS_ISSUER` and `DRIVE_STAFF_ACCESS_AUD` for both
   `/api/operator/abuse` and `/api/operator/invites`.
3. Complete the live Kofra staging grant deletion proof (`docs/privacy/purge-proof.md`
   in `TogetherWeOwn/riaklo`), confirm both Cloudflare and Kofra provider terms,
   observe live 7-day log expiry, and record a human escalation drill.
