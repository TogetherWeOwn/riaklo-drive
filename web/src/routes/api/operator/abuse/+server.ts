import { json, type RequestEvent } from '@sveltejs/kit';
import { problem } from '$lib/drive';
import { abuseFor, isSyntheticMember } from '$lib/server/core';
import { accountId as isCoreAccountId } from '$lib/server/core-oidc';
import { validId } from '$lib/server/entry-input';
import { boundedBody, reply, unwrap } from '$lib/server/http';
import { shareKeyHash } from '$lib/server/abuse';
import type { RequestHandler } from './$types';

async function operator(event: RequestEvent) {
  const abuse = abuseFor(event);
  const secret = event.platform?.env.DRIVE_ABUSE_OPERATOR_KEY;
  if (!abuse || !secret || !/^[a-zA-Z0-9_-]{43,128}$/.test(secret)) return unwrap(problem('missing'), event);
  const header = event.request.headers.get('authorization');
  if (!header || !/^Bearer [a-zA-Z0-9_-]{43,128}$/.test(header)) return unwrap(problem('missing'), event);
  const [presented, expected] = await Promise.all([shareKeyHash(header.slice(7)), shareKeyHash(secret)]);
  const encode = new TextEncoder();
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean };
  if (!subtle.timingSafeEqual(encode.encode(presented), encode.encode(expected))) return unwrap(problem('missing'), event);
  return abuse;
}

export const GET: RequestHandler = async (event) => {
  const abuse = await operator(event);
  const id = event.url.searchParams.get('report');
  if (id !== null && !validId(id)) return reply(problem('invalid'), event);
  const { results } = await abuse.inbox(id);
  return json({ reports: results });
};

export const POST: RequestHandler = async (event) => {
  const abuse = await operator(event);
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
  let { accountId, id } = input;
  if (input.reportId !== undefined) {
    if (accountId !== undefined || id !== undefined || typeof input.reportId !== 'string' || !validId(input.reportId)) {
      return reply(problem('invalid'), event);
    }
    const { results: [report] } = await abuse.inbox(input.reportId);
    if (!report) return reply(problem('missing'), event);
    accountId = report.accountId;
    if (!isCoreAccountId(accountId) && !isSyntheticMember(accountId)) return reply(problem('invalid'), event);
    id = input.target === 'share' ? report.shareId : input.target === 'file' ? report.fileId : accountId;
    if (input.target !== 'account' && !validId(id)) return reply(problem('invalid'), event);
  } else if (typeof accountId !== 'string' || !isSyntheticMember(accountId) || typeof id !== 'string' || !validId(id)) {
    return reply(problem('invalid'), event);
  }
  const result = await abuse.moderate(input.target, accountId, id, input.disabled, event.locals.requestId);
  return result ? json({ ...result, requestId: event.locals.requestId }) : reply(problem('missing'), event);
};
