import { fail, type ActionFailure, type RequestEvent } from '@sveltejs/kit';
import { supportEmailLimit, supportMessageLimit, supportRequestId } from '$lib/support';
import { boundedBody } from './http';

type Kind = 'contact' | 'report';
type SupportValues = {
  submissionId: string;
  reportedRequestId: string;
  replyEmail: string;
  message: string;
};
type SupportFailure = { error: string; requestId: string; values?: SupportValues };
export type SupportFormResult = SupportFailure | { saved: true };

const unavailable = 'Support messages are temporarily unavailable. Try again later.';

export function loadSupportForm({ platform, url, locals }: RequestEvent) {
  return {
    enabled: !!(platform?.env.SUPPORT_DB && platform.env.SUPPORT_RATE_LIMIT),
    requestId: locals.requestId,
    submissionId: crypto.randomUUID(),
    reportedRequestId: supportRequestId(url.searchParams.get('requestId'))
  };
}

export async function submitSupport(event: RequestEvent, kind: Kind): Promise<ActionFailure<SupportFailure> | { saved: true }> {
  const { request, platform, locals } = event;
  const requestId = locals.requestId;
  const database = platform?.env.SUPPORT_DB;
  const rateLimit = platform?.env.SUPPORT_RATE_LIMIT;
  if (!database || !rateLimit) return fail(503, { error: unavailable, requestId });

  if (request.headers.get('content-type')?.split(';', 1)[0].toLowerCase() !== 'application/x-www-form-urlencoded') {
    return fail(415, { error: 'Use the support form to send your message.', requestId });
  }
  const body = await boundedBody(request, 32 * 1024);
  if (!body) return fail(413, { error: 'Your message is too long. Shorten it and try again.', requestId });

  const fields = new URLSearchParams(new TextDecoder().decode(body));
  const submissionId = supportRequestId(fields.get('submissionId'));
  const rawRequestId = fields.get('reportedRequestId')?.trim() ?? '';
  const reportedRequestId = supportRequestId(rawRequestId);
  const replyEmail = fields.get('replyEmail')?.trim() ?? '';
  const message = fields.get('message')?.trim() ?? '';
  const values = {
    submissionId,
    reportedRequestId: rawRequestId.slice(0, 36),
    replyEmail: replyEmail.slice(0, supportEmailLimit),
    message: message.slice(0, supportMessageLimit)
  };
  if (!submissionId) return fail(400, { error: 'Reload this page and try again.', requestId, values });
  if (rawRequestId && !reportedRequestId) {
    return fail(400, { error: 'Enter the request ID shown with the error, or leave it blank.', requestId, values });
  }
  if (replyEmail && (replyEmail.length > supportEmailLimit || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyEmail))) {
    return fail(400, { error: 'Enter a valid reply email address, or leave it blank.', requestId, values });
  }
  if (!message || message.length > supportMessageLimit) {
    return fail(400, { error: `Enter a message up to ${supportMessageLimit} characters long.`, requestId, values });
  }

  try {
    const { success: allowed } = await rateLimit.limit({ key: request.headers.get('cf-connecting-ip') ?? 'unknown' });
    if (!allowed) return fail(429, { error: 'Too many messages. Wait a minute and try again.', requestId, values });
    const result = await database.prepare(`
      INSERT INTO support_messages (id, kind, request_id, reported_request_id, reply_email, message, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).bind(submissionId, kind, requestId, reportedRequestId || null, replyEmail || null, message, Date.now()).run();
    if (!result.success) throw new Error('Support write failed');
  } catch {
    console.error({ event: 'support_submission_failed', requestId });
    return fail(503, { error: unavailable, requestId, values });
  }
  return { saved: true };
}

export type SupportFormData = ReturnType<typeof loadSupportForm>;
