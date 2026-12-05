import { json, type RequestEvent } from '@sveltejs/kit';
import { ok, problem, type Result } from '#lib/drive.ts';
import { isPreview } from '#lib/server/core.ts';
import { accountId, coreSignInEnabled } from '#lib/server/core-oidc.ts';
import { validId } from '#lib/server/entry-input.ts';
import { boundedBody, reply } from '#lib/server/http.ts';
import { issueInvitation, maxInviteLifetimeSeconds, revokeInvitation } from '#lib/server/invitations.ts';
import { authorizedOperator } from '#lib/server/operator.ts';
import type { RequestHandler } from './$types';

async function input(event: RequestEvent): Promise<Result<{ db: D1Database; data: Record<string, unknown> }>> {
  const env = event.locals.env;
  const db = env?.DRIVE_LIBRARY;
  const key = env?.DRIVE_INVITE_OPERATOR_KEY;
  if (!db || !key || key === env.DRIVE_ABUSE_OPERATOR_KEY || isPreview(event) ||
      !coreSignInEnabled(event) || !await authorizedOperator(event.request, key)) {
    return problem('inviteNotFound');
  }

  const body = await boundedBody(event.request, 1024);
  if (body) {
    try {
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
      if (value && typeof value === 'object' && !Array.isArray(value)) return ok({ db, data: value });
    } catch {
      return problem('inviteRequestInvalid');
    }
  }
  return problem('inviteRequestInvalid');
}

export const POST: RequestHandler = async (event) => {
  const request = await input(event);
  if (!request.ok) return reply(request, event);
  const { db, data: { expiresInSeconds, recipientAccountId } } = request.value;
  if (typeof expiresInSeconds !== 'number' || !Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > maxInviteLifetimeSeconds) {
    return reply(problem('inviteRequestInvalid'), event);
  }
  if (recipientAccountId !== undefined && !accountId(recipientAccountId)) {
    return reply(problem('inviteRequestInvalid'), event);
  }
  const invite = await issueInvitation(db, expiresInSeconds, recipientAccountId);
  if (!invite) return reply(problem('accountClosed'), event);
  return json({ ...invite, requestId: event.locals.requestId }, { status: 201 });
};

export const DELETE: RequestHandler = async (event) => {
  const request = await input(event);
  if (!request.ok) return reply(request, event);
  const { db, data: { id } } = request.value;
  if (typeof id !== 'string' || !validId(id)) return reply(problem('inviteRequestInvalid'), event);
  const result = await revokeInvitation(db, id);
  return result.ok ? json({ id, requestId: event.locals.requestId }) : reply(result, event);
};
