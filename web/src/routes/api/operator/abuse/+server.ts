import { json, type RequestEvent } from '@sveltejs/kit';
import { problem } from '#lib/drive.ts';
import type { ReportReason } from '#lib/shares.ts';
import { abuseFor, isPreview, isSyntheticMember } from '#lib/server/core.ts';
import { accountId as isCoreAccountId } from '#lib/server/core-oidc.ts';
import { validId } from '#lib/server/entry-input.ts';
import { boundedBody, reply, unwrap } from '#lib/server/http.ts';
import { authorizedOperator, staffActor } from '#lib/server/operator.ts';
import type { RequestHandler } from './$types';

async function operator(event: RequestEvent) {
  const { env, requestId } = event.locals;
  const abuse = abuseFor(event);
  if (abuse && await authorizedOperator(event.request, env.DRIVE_ABUSE_OPERATOR_KEY)) {
    // The key is shared. Away from the synthetic preview, staff must also prove who they are.
    const actor = isPreview(event) ? 'preview-operator' : await staffActor(event.request, env);
    if (actor) return { abuse, staff: { actor, requestId } };
  }
  return unwrap(problem('missing'), event);
}

export const GET: RequestHandler = async (event) => {
  const { abuse, staff } = await operator(event);
  const id = event.url.searchParams.get('report');
  if (id !== null && !validId(id)) return reply(problem('invalid'), event);
  return json({ reports: await abuse.inbox(id, staff) });
};

export const POST: RequestHandler = async (event) => {
  const { abuse, staff } = await operator(event);
  const body = await boundedBody(event.request, 1024);
  let input;
  try {
    input = body && JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return reply(problem('invalid'), event);
  }
  if (!input || !['share', 'file', 'account'].includes(input.target) || typeof input.disabled !== 'boolean') {
    return reply(problem('invalid'), event);
  }
  if (input.notifyMember !== undefined && typeof input.notifyMember !== 'boolean') {
    return reply(problem('invalid'), event);
  }
  if (input.preserve !== undefined && (typeof input.preserve !== 'boolean' || input.target !== 'file')) {
    return reply(problem('invalid'), event);
  }
  let { accountId, id } = input;
  let reason: ReportReason | undefined;
  if (input.reportId !== undefined) {
    if (accountId !== undefined || id !== undefined || typeof input.reportId !== 'string' || !validId(input.reportId)) {
      return reply(problem('invalid'), event);
    }
    const [report] = await abuse.inbox(input.reportId, staff, 'moderate');
    if (!report) return reply(problem('missing'), event);
    ({ accountId, reason } = report);
    if (!isCoreAccountId(accountId) && !isSyntheticMember(accountId)) return reply(problem('invalid'), event);
    id = input.target === 'share' ? report.shareId : input.target === 'file' ? report.fileId : accountId;
    if (input.target !== 'account' && !validId(id)) return reply(problem('invalid'), event);
  } else {
    if (typeof accountId !== 'string' || (!isCoreAccountId(accountId) && !isSyntheticMember(accountId)) ||
        typeof id !== 'string' || (input.target === 'account' ? id !== accountId : !validId(id))) {
      return reply(problem('invalid'), event);
    }
    await abuse.recordStaffAccess(staff, 'moderate', null);
  }
  const notifyMember = input.notifyMember ?? reason !== 'child-safety';
  const result = await abuse.moderate(input.target, accountId, id, input.disabled, staff, reason, notifyMember);
  if (!result) return reply(problem('missing'), event);
  if (input.preserve !== undefined) {
    const hold = await abuse.setHold(accountId, id, input.preserve, staff);
    if (!hold) return reply(problem('missing'), event);
    return json({ ...result, ...hold, requestId: event.locals.requestId });
  }
  return json({ ...result, requestId: event.locals.requestId });
};
