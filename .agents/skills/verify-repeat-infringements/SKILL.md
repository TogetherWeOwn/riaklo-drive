---
name: verify-repeat-infringements
description: Formally verify Riaklo Drive repeat-infringer retention, history purges, and Core closure callbacks with TLA+ and offline D1 permutation tests. Use whenever editing repeat-infringer counting, moderation disables, account-closure purge dating, or retention queries.
---

# Verify repeat-infringer retention

This check verifies that copyright repeat-infringer counts survive the 1,095-day moderation history purge, keep their first Core closure timestamp across retries, never leave undated rows after a purge acknowledgment, and expire only three calendar years after account closure. Breaking any of those rules either drops prior copyright strikes prematurely or retains closed-account records past the published retention period.

## Coverage and sync commit

Last confirmed against commit `89103ee7d1e44e1331b446a6f8d7d5d02cd634dc`.

Covered code:

- `web/src/lib/server/abuse.ts` (`Abuse.moderate`)
- `web/src/lib/server/core-closures.ts` (`parseCoreClosureBatch`, `receiveCoreClosures`, `dateRepeatInfringements`, `purgeCoreAccountMetadata`)
- `web/src/lib/server/core-oidc.ts` (`UnixSeconds`, `deadline`)
- `web/src/lib/server/retention.ts` (`MAX_RECORD_AGE_MS`, `purgeModerationAndInvitations`)
- `web/src/lib/server/lifecycle.ts` (`Lifecycle.recordCoreClosure`, `purgeExpired`)
- `web/worker.ts` (`scheduled`)
- `web/migrations/0013_repeat_infringements.sql`

Before trusting a pass, run `git diff 89103ee7d1e44e1331b446a6f8d7d5d02cd634dc HEAD` on the files above. If any covered file changed, inspect the diff against `RepeatInfringements.tla` or run `/maintain-formal-verification-skill`. Move the sync commit forward only after confirming the model still matches the code.

## Model mapping

- `BeginFileCopyrightBatch`, `BeginShareCopyrightBatch`, `BeginInflightShareCopyright`, `BeginInflightShareCopyrightBatch`, `FinishCopyrightBatch`, `ModerateFileOther`, and `LiftFileDisable` map to `Abuse.moderate` in `web/src/lib/server/abuse.ts`. Splitting copyright moderation into begin and finish steps allows `D1ClockReachesDue` to advance `d1Clock` between the two batch statements while the atomic D1 transaction blocks concurrent mutations.
- `DeleteEntry` and `PurgeExpiredEntries` map to `purgeExpired` in `web/src/lib/server/lifecycle.ts`.
- `HistoryPurge1095` and `PurgeRepeatInfringements` map to `purgeModerationAndInvitations` in `web/src/lib/server/retention.ts`.
- `ReceiveWindow`, `ReceivePurgeWithDate`, and `ReceivePurgeMissingDate` map to `receiveCoreClosures`, `purgeCoreAccountMetadata`, and `dateRepeatInfringements` in `web/src/lib/server/core-closures.ts`.

## Run the checks

1. Check the TLA+ model with `/statechart` against `RepeatInfringements.tla` and `RepeatInfringements.cfg` in this folder, writing output to a scratch directory outside the checkout. To inspect the state diagram, run `/statechart` with `RepeatInfringementsChart.cfg` and `view.mjs`.
2. Run the type check and offline Miniflare D1 permutation suite:

```sh
npm --prefix web run check && npm --prefix web test
```

## Interpret failures and update

When `/statechart` reports a broken invariant, replay every step of its shortest path against the real code on local Miniflare D1 (`web/tests/repeat-infringements.test.ts`).

- If every step executes against real D1 and breaks the invariant, the failure is a real bug. Fix the code, add a regression test, and rerun both checks.
- If a step cannot happen in the real code, the model drifted. Update `RepeatInfringements.tla` from the code and rerun `/statechart`.
- If a change intentionally alters a retention rule, cite the policy or issue that authorizes the change, update the invariant and tests together, and verify the updated check fails on a broken variant before committing.

## Scope and bounds

- `RepeatInfringements.cfg` checks 2 synthetic items, 2 distinct closure dates, independent Worker and D1 clocks (`workerClock` and `d1Clock`), and mid-batch D1 clock crossings between action and repeat-infringer writes across all reachable interleavings (171,178 states, 7 invariants including `CopyrightDisableHasRecord`). `RepeatInfringementsChart.cfg` bounds the graph to 1 item and 1 date (497 states, 10 chart states, 16 arrows) and hides non-copyright disables, lifts, entry deletions, and 1,095-day history purges in `view.mjs`.
- The TLA+ model abstracts calendar-year SQLite arithmetic into `before`, `before_1ms`, and `at_3y`. Exact SQLite `+3 years` and leap-day boundaries are checked against real D1 in `web/tests/repeat-infringements.test.ts`.
- The model assumes D1's single-primary `unixepoch()` clock is monotonic across `delete_after` for accounts with zero prior repeat-infringer rows and that `db.batch()` commits both statements atomically without concurrent mutations between them. It does not cover live Core Workers, production flags, R2 or Kofra object storage, or D1 backups and restores.
