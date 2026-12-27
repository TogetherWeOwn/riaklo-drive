import { fail, type RequestEvent } from '@sveltejs/kit';
import { problem, type Problem } from '#lib/drive.ts';
import { reportReasons, type ReportReason } from '#lib/shares.ts';
import { validId } from '#lib/server/entry-input.ts';
import { describe, readForm, unwrap } from '#lib/server/http.ts';
import { findShare, presentedShare, shareCookie } from '#lib/server/share-access.ts';
import { findBetaShare, openShare } from '#lib/server/share-request.ts';
import type { Actions, PageServerLoad } from './$types';

export const csr = false;

export const load: PageServerLoad = async (event) => {
  await openShare(event);
  const path = `/share/${event.params.id}`;
  const item = event.url.searchParams.get('item');
  const after = event.url.searchParams.get('after') ?? '';
  if ((item !== null && !validId(item)) || (after && !validId(after))) {
    return unwrap(problem('shareMissing'), event);
  }
  const beta = await findBetaShare(event);
  const view = beta && await beta.shares.view(beta.link, item, after, Date.now());
  if (view) {
    const download = view.entry.kind === 'file' ? `${path}/download/${view.entry.id}` : null;
    return { ...view, path, item, download, size: null };
  }
  const legacy = !item && !after && await findShare(event, event.cookies.get(shareCookie));
  if (!legacy) return unwrap(problem('shareMissing'), event);
  return {
    entry: { id: event.params.id, name: legacy.file.name, kind: 'file' as const, parent: null },
    entries: [], next: null, path, item, download: `${path}/download`, size: legacy.file.size
  };
};

function reportError(event: RequestEvent, code: Problem) {
  const { status, ...body } = describe(code, event.locals.requestId);
  return fail(status, body);
}

// The page behind a withdrawn link no longer renders, so the error page carries the answer.
async function reportWithdrawn(event: RequestEvent<{ id: string }>, item: string | null, reason: ReportReason) {
  const share = await presentedShare(event, event.cookies.get(shareCookie));
  const result = await share?.abuse.reportWithdrawn(share.id, share.hash, item, event.locals.requestId, reason);
  if (result === 'recorded') return unwrap(problem('reportWithdrawn'), event);
  return unwrap(problem(result === 'limited' ? 'reportLimited' : 'shareMissing'), event);
}

export const actions: Actions = {
  report: async (event) => {
    const item = event.url.searchParams.get('item');
    if (item !== null && !validId(item)) return unwrap(problem('shareMissing'), event);
    const beta = await findBetaShare(event);
    const legacy = !item && await findShare(event, event.cookies.get(shareCookie));
    const form = await readForm(event.request);
    const reason = form?.get('reason');
    if (typeof reason !== 'string' || !Object.hasOwn(reportReasons, reason)) return reportError(event, 'reportInvalid');
    const requestId = event.locals.requestId;
    if (legacy) {
      if (await legacy.abuse.report(legacy.id, legacy.hash, requestId, reason as ReportReason)) {
        return { reported: true, requestId };
      }
      if (!await legacy.abuse.file(legacy.id, legacy.hash)) return reportWithdrawn(event, item, reason as ReportReason);
      return reportError(event, 'reportLimited');
    }
    if (!beta) return reportWithdrawn(event, item, reason as ReportReason);
    const result = await beta.shares.report(beta.link, item, reason as ReportReason, Date.now(), requestId);
    if (result === 'missing') return reportWithdrawn(event, item, reason as ReportReason);
    if (result === 'limited') return reportError(event, 'reportLimited');
    return { reported: true, requestId };
  }
};
