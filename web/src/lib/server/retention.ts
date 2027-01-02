export const MAX_RECORD_AGE_MS = 1_095 * 24 * 60 * 60 * 1_000;

export async function purgeSupportRecords(db: D1Database, now: number) {
  const { meta } = await db.prepare(`DELETE FROM support_messages WHERE created_at <= ?1`)
    .bind(now - MAX_RECORD_AGE_MS).run();
  return meta.changes;
}

export async function purgeModerationAndInvitations(db: D1Database, now: number) {
  const cutoff = now - MAX_RECORD_AGE_MS;
  const [reports, actions, shares, invitations, infringements, staffAccess, memberNotices, inviteAudit] = await db.batch([
    db.prepare(`DELETE FROM drive_abuse_reports WHERE created_at <= ?1`).bind(cutoff),
    db.prepare(`DELETE FROM drive_abuse_actions WHERE created_at <= ?1`).bind(cutoff),
    db.prepare(`DELETE FROM drive_shares AS s
      WHERE (s.expires_at <= ?2 OR s.revoked_at <= ?2 OR EXISTS (
        SELECT 1 FROM drive_closures c WHERE c.account_id = s.account_id AND c.delete_after <= ?1
      ))
      AND NOT EXISTS (SELECT 1 FROM drive_abuse_reports WHERE share_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM drive_abuse_actions
        WHERE target = 'share' AND account_id = s.account_id AND target_id = s.id)`).bind(now, cutoff),
    db.prepare(`DELETE FROM drive_invitations
      WHERE account_id IS NULL AND (expires_at <= ?1 / 1000 OR revoked_at IS NOT NULL OR redeemed_at IS NOT NULL)`).bind(now),
    db.prepare(`DELETE FROM drive_repeat_infringements
      WHERE unixepoch(account_closed_at, 'unixepoch', '+3 years') * 1000 <= ?1`).bind(now),
    db.prepare(`DELETE FROM drive_staff_access WHERE created_at <= ?1`).bind(cutoff),
    db.prepare(`DELETE FROM drive_member_notices WHERE created_at <= ?1`).bind(cutoff),
    db.prepare(`DELETE FROM drive_invite_audit WHERE created_at <= ?1`).bind(cutoff)
  ]);
  return {
    moderationReportsDeleted: reports.meta.changes,
    moderationActionsDeleted: actions.meta.changes,
    obsoleteSharesDeleted: shares.meta.changes,
    obsoleteInvitationsDeleted: invitations.meta.changes,
    repeatInfringementsDeleted: infringements.meta.changes,
    staffAccessDeleted: staffAccess.meta.changes,
    memberNoticesDeleted: memberNotices.meta.changes,
    inviteAuditDeleted: inviteAudit.meta.changes
  };
}
