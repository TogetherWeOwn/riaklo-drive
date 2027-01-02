import { json, type RequestEvent } from '@sveltejs/kit';
import { ok, problem, type Result } from '#lib/drive.ts';
import { isPreview } from '#lib/server/core.ts';
import { accountId, coreSignInEnabled } from '#lib/server/core-oidc.ts';
import { validId } from '#lib/server/entry-input.ts';
import { boundedBody, reply } from '#lib/server/http.ts';
import { issueInvitation, maxInviteLifetimeSeconds, revokeInvitation } from '#lib/server/invitations.ts';
import { authorizedOperator, staffActor } from '#lib/server/operator.ts';
import type { RequestHandler } from './$types';

async function input(event: RequestEvent): Promise<Result<{ db: D1Database; actor: string; data: Record<string, unknown> }>> {
  const env = event.locals.env;
  const db = env?.DRIVE_LIBRARY;
  const key = env?.DRIVE_INVITE_OPERATOR_KEY;
  if (!db || !key || key === env.DRIVE_ABUSE_OPERATOR_KEY || isPreview(event) ||
      !coreSignInEnabled(event) || !await authorizedOperator(event.request, key)) {
    return problem('inviteNotFound');
  }
  // The invite key is shared; require a personal staff sign-in so every issue and revoke names the operator.
  const actor = await staffActor(event.request, env);
  if (!actor) return problem('inviteNotFound');

  const body = await boundedBody(event.request, 1024);
  if (body) {
    try {
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
      if (value && typeof value === 'object' && !Array.isArray(value)) return ok({ db, actor, data: value });
    } catch {
      return problem('inviteRequestInvalid');
    }
  }
  return problem('inviteRequestInvalid');
}

function recordInviteAudit(db: D1Database, actor: string, operation: 'issue' | 'revoke', invitationId: string, requestId: string) {
  return db.prepare(`
    INSERT INTO drive_invite_audit (actor, operation, invitation_id, request_id, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).bind(actor, operation, invitationId, requestId, Date.now()).run();
}

export const POST: RequestHandler = async (event) => {
  const request = await input(event);
  if (!request.ok) return reply(request, event);
  const { db, actor, data: { expiresInSeconds, recipientAccountId } } = request.value;
  if (typeof expiresInSeconds !== 'number' || !Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > maxInviteLifetimeSeconds) {
    return reply(problem('inviteRequestInvalid'), event);
  }
  if (recipientAccountId !== undefined && !accountId(recipientAccountId)) {
    return reply(problem('inviteRequestInvalid'), event);
  }
  const invite = await issueInvitation(db, expiresInSeconds, recipientAccountId);
  if (!invite) return reply(problem('accountClosed'), event);
  await recordInviteAudit(db, actor, 'issue', invite.id, event.locals.requestId);
  return json({ ...invite, requestId: event.locals.requestId }, { status: 201 });
};

export const DELETE: RequestHandler = async (event) => {
  const request = await input(event);
  if (!request.ok) return reply(request, event);
  const { db, actor, data: { id } } = request.value;
  if (typeof id !== 'string' || !validId(id)) return reply(problem('inviteRequestInvalid'), event);
  const result = await revokeInvitation(db, id);
  if (!result.ok) return reply(result, event);
  await recordInviteAudit(db, actor, 'revoke', id, event.locals.requestId);
  return json({ id, requestId: event.locals.requestId });
};
