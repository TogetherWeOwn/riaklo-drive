# Drive abuse response

Apply all D1 migrations, including `0005_abuse.sql`, to every library, transfer, and lifecycle database before deploying the Worker. Existing disables continue to apply when the flag is off. Keep `DRIVE_ABUSE_ENABLED=false` outside an isolated synthetic preview. In that preview, configure a distinct `DRIVE_ABUSE_OPERATOR_KEY` Worker secret, an operator-controlled HTTPS endpoint in `DRIVE_ABUSE_NOTIFY_URL`, and its bearer secret in `DRIVE_ABUSE_NOTIFY_KEY`. Schedule the Worker every minute. The endpoint receives the event name and request ID and deduplicates by the `Idempotency-Key` header. Failed deliveries remain in D1 for retry. Query Workers Logs for `drive_abuse_notification_failed` and check the inbox if delivery stalls.

1. Look up the notification or visitor's request ID using `GET /api/operator/abuse?report=<request-id>` with the operator bearer credential. A request without the query lists the latest 50 reports. Record the request ID, time, report category, and affected IDs in the restricted incident record. Treat the category as a report from a visitor.
2. Disable access with `POST /api/operator/abuse` and JSON fields `target`, `accountId`, `id`, and `disabled: true`. Use the reported share ID for `share`, the file ID for `file`, and the account ID for both fields for `account`. To act directly on a report, supply its request ID as `reportId` in place of `accountId` and `id`. A folder report can disable its link, while a report about a file inside a folder can also disable the file. Use share scope to invalidate one link and file scope to take down content. File scope blocks owner downloads, export downloads, and all public links for the file, including new ones. An account disable blocks Drive sign-in, existing Drive sessions, exports, and its public shares. Verify with a new request and record the action's request ID. The audit rows in `drive_abuse_actions` record the target, transition, synthetic operator identity, time, and request ID. A duplicate state request makes no extra transition. The response includes `repeatInfringerCount`, the number of distinct items with a file or share disable in the member’s retained moderation history or repeat-infringer records. History is purged at 1,095 days. A repeat-infringer record is made when you disable a file or share with the `reportId` of a copyright report. Use that `reportId` even if the item is already disabled. Active restrictions stay enforced until lifted or their target is purged.
3. For suspected child sexual exploitation, disable access immediately and escalate to the designated Privacy & Legal Officer on call. Ask them to direct preservation in Kofra and the authorized operator's report to the [NCMEC CyberTipline](https://www.missingkids.org/gethelpnow/cybertipline) without delay. Record the escalation time, reporting decision, and CyberTipline confirmation in the restricted incident record. Keep the original in Kofra. Keep media, screenshots, downloads, and bearer links out of emails, tickets, chat, logs, and the notification. Contact Privacy & Legal before any scheduled deletion could remove evidence.
4. After the incident lead authorizes restoration, send the same target with `disabled: false`, verify the change, and record its request ID. The other disable scopes, revocation, expiry, and closure still apply. Moving a file to Trash permanently revokes its links. In-flight downloads that already started can finish.

The preview uses one synthetic operator identity. Production release requires evidence for member-data handling, report retention, observability, and the escalation procedure. The release pull request must show that the published text describes what the feature does with data, that promised deletion works, and that platform terms are met. The Release Reviewer checks this evidence. The owner decides the copyright agent and DMCA counter-notice and repeat-infringer terms.


Drive deletes content reports and moderation action history once the records
are 1,095 days old. Active restrictions keep only the enforcement scope, account
and target IDs. Removing the underlying file or share, purging the account or
lifting the restriction removes that state.

A repeat-infringer record holds only the account and item IDs. It survives the
moderation history purge, file deletion, account purge and a lifted
restriction. Drive deletes it three calendar years after the account closed.
Core must send that date as `account_closed_at` with each closure delivery
([contract](https://github.com/TogetherWeOwn/riaklo/issues/113)). Without the date,
Drive keeps the record, leaves the purge unacknowledged so that Core sends it
again, and fails the scheduled run. Do not turn on lifecycle and abuse handling
together until Core sends the date.
