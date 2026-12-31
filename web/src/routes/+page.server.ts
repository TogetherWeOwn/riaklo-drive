import { error, fail, isHttpError, redirect, type RequestEvent } from '@sveltejs/kit';
import { problem, type Problem } from '#lib/drive.ts';
import { abuseFor, activeSession, coreClient, driveSession, isPreview, sessionCookie, shareConfig } from '#lib/server/core.ts';
import { describe, readForm, unwrap } from '#lib/server/http.ts';
import { validId } from '#lib/server/entry-input.ts';
import { Signals } from '#lib/server/signals.ts';
import { checkSignInRate, coreIssuer, coreSignInEnabled } from '#lib/server/core-oidc.ts';
import { driveReadOnly, searchEnabled } from '#lib/server/release-controls.ts';
import { stripeCheckoutOrigin } from '#lib/server/paid-pilot.ts';
import { parseLibraryPage } from '#lib/server/library.ts';
import { PREVIEW_SESSION_SECONDS } from '#lib/server/preview-files.ts';
import type { Actions, PageServerLoad } from './$types';

function filesUnavailable(event: RequestEvent): never {
  error(503, { message: 'Your files could not be opened.', requestId: event.locals.requestId, retryFiles: true });
}

export const load: PageServerLoad = async (event) => {
  const start = Date.now();
  const preview = isPreview(event);
  const session = await driveSession(event).catch((failure: unknown) => {
    if (isHttpError(failure)) throw failure;
    return filesUnavailable(event);
  });
  const billing = session?.paid ? { plan: session.paid.plan } : null;
  const readOnly = driveReadOnly(event, session?.paid);
  // Track reconnect preloads so SvelteKit reads a fresh listing even in the same folder.
  event.url.searchParams.get('refresh');
  const folder = event.url.searchParams.get('folder') || null;
  if (!session || session.mode === 'billing') return { preview, acceptsInvites: !preview && coreSignInEnabled(event), readOnly, billing, workspace: null };
  if (folder && !validId(folder)) unwrap(problem('missing'), event);
  const member = { name: session.member.name };
  if (session.mode === 'transfers') {
    const listing = await session.files.list(folder).catch(() => filesUnavailable(event));
    return { preview, readOnly, billing, workspace: { mode: session.mode, member, listing: unwrap(listing, event) } };
  }
  const page = unwrap(parseLibraryPage(event.url.searchParams), event);
  const requested = readOnly ? null : event.url.searchParams.get('move');
  // Read the closure alongside the listing. Only a move needs it first.
  const closureRead = Promise.resolve(session.lifecycle?.state()).catch(() => filesUnavailable(event));
  const moving = requested !== null && !await closureRead ? requested : null;
  if (moving !== null && !validId(moving)) unwrap(problem('missing'), event);
  const signals = new Signals(event.locals.env.DRIVE_SIGNALS);
  const listed = session.files.list(folder, page, {
    foldersOnly: moving !== null,
    includePending: !!session.uploads && !moving && !readOnly
  }).then(
    (result) => {
      signals.listing(result.ok ? 'ok' : 'error', Date.now() - start);
      return result;
    },
    (error: unknown) => {
      signals.listing('error', Date.now() - start);
      throw error;
    }
  );
  const [closure, folderResult, source, quota] = await Promise.all([
    closureRead,
    listed,
    moving ? session.files.find(moving) : null,
    session.uploads?.quota(() => listed.then((result) => {
      if (!result.ok) throw new Error('Listing unavailable');
      return result.value.usage;
    }))
  ]).catch((failure: unknown) => {
    if (isHttpError(failure)) throw failure;
    return filesUnavailable(event);
  });
  if (closure && closure.deleteAfter <= Date.now()) redirect(303, '/data');
  const { pendingUploads, usage: _usage, ...listing } = unwrap(folderResult, event);
  return { preview, readOnly, billing, workspace: {
    mode: session.mode, member, shares: !!shareConfig(event), sharing: !!abuseFor(event), lifecycle: !!session.lifecycle, search: searchEnabled(event), canExport: session.paid?.canExport ?? true, closure: closure ?? null, listing, moving: source ? unwrap(source, event) : null,
    uploads: session.uploads ? { pendingUploads, maxUploadBytes: session.uploads.maxUploadBytes } : null,
    quota: quota?.ok ? quota.value : null,
    quotaErrorId: quota?.ok === false ? event.locals.requestId : null
  } };
};

function actionError(event: RequestEvent, code: Problem, action: string) {
  const { status, message, requestId } = describe(code, event.locals.requestId);
  if (action !== 'signIn') return fail(status, { message, requestId, action });
  const signInMessage = {
    forbidden: 'The preview key could not be verified. Check it and try again.',
    invalid: 'Sign-in details could not be read. Enter them again and retry.',
    unavailable: 'Sign-in could not open your workspace. Try again in a moment.'
  };
  return fail(status, {
    message: code in signInMessage ? signInMessage[code as keyof typeof signInMessage] : message,
    requestId, action, problem: code
  });
}

async function edit(event: RequestEvent, action: 'folder' | 'rename' | 'move' | 'delete' | 'discard' | 'trash') {
  const session = await activeSession(event);
  if (!session) return actionError(event, 'unauthorized', action);
  if (driveReadOnly(event, session.paid)) return actionError(event, 'readOnly', action);
  const form = await readForm(event.request);
  if (!form) return actionError(event, 'invalid', action);
  const name = form.get('name');
  const id = form.get('id');
  const folder = form.get('folder');
  const validFolder = folder === '' || (typeof folder === 'string' && validId(folder));
  if (action === 'folder') {
    if (typeof name !== 'string' || !validFolder) {
      return actionError(event, 'invalid', action);
    }
    const result = await session.files.createFolder(folder || null, name);
    if (!result.ok) return actionError(event, result.problem, action);
    if (session.mode === 'library' && (event.url.searchParams.has('before') || event.url.searchParams.has('after'))) {
      redirect(303, folder ? `/?folder=${encodeURIComponent(folder)}` : '/');
    }
    return { action, message: 'Folder created.' };
  }
  if (typeof id !== 'string' || !validId(id)) return actionError(event, 'invalid', action);
  if (action === 'trash') {
    if (session.mode !== 'library' || !session.lifecycle) return actionError(event, 'unavailable', action);
    const result = await session.lifecycle.trash(id);
    return result.ok ? { action, message: 'Moved to Trash.' } : actionError(event, result.problem, action);
  }
  if (action === 'move') {
    if (session.mode !== 'library') return actionError(event, 'unavailable', action);
    if (!validFolder) return actionError(event, 'invalid', action);
    const result = await session.files.move(id, folder || null);
    if (!result.ok) return actionError(event, result.problem, action);
    redirect(303, result.value.parent ? `/?folder=${encodeURIComponent(result.value.parent)}` : '/');
  }
  if (action === 'discard') {
    if (!session.uploads) return actionError(event, 'unavailable', action);
    const result = await session.uploads.abortUpload(id);
    return result.ok ? { action, message: 'Upload discarded.' } : actionError(event, result.problem, action);
  }
  if (action === 'delete') {
    if (session.mode !== 'transfers') return actionError(event, 'unavailable', action);
    const result = await session.files.remove(id);
    return result.ok ? { action, message: 'Item deleted.' } : actionError(event, result.problem, action);
  }
  if (typeof name !== 'string') return actionError(event, 'invalid', action);
  const result = await session.files.rename(id, name);
  return result.ok ? { action, message: 'Item renamed.' } : actionError(event, result.problem, action);
}

export const actions: Actions = {
  signIn: async (event) => {
    const signals = new Signals(event.locals.env.DRIVE_SIGNALS);
    signals.signIn('attempt');
    await checkSignInRate(event, 'signin');
    const preview = isPreview(event);
    const form = event.request.body ? await readForm(event.request).catch(() => undefined) : undefined;
    if (!form && (preview || event.request.body)) return actionError(event, 'invalid', 'signIn');
    const key = form?.get('previewKey');
    const invite = form?.get('inviteCode');
    if (invite && typeof invite !== 'string') return actionError(event, 'inviteInvalid', 'signIn');
    const core = coreClient(event);
    const credential = event.cookies.get(sessionCookie(event.url));
    const member = credential ? await core.session(credential).catch(() => undefined) : null;
    if (member === undefined) return actionError(event, 'unavailable', 'signIn');
    if (member) {
      signals.signIn('existing');
      redirect(303, '/');
    }
    const result = await core.signIn({
      returnTo: event.url.origin,
      previewKey: typeof key === 'string' ? key : undefined,
      inviteCode: typeof invite === 'string' ? invite : undefined
    })
      .catch(() => problem('unavailable'));
    if (!result.ok) return actionError(event, result.problem, 'signIn');
    if (result.value.kind === 'redirect') {
      const issuer = coreIssuer(event.locals.env);
      if (!issuer) return actionError(event, 'unavailable', 'signIn');
      signals.signIn('redirect');
      redirect(303, result.value.url, { external: [issuer] });
    }
    event.cookies.set(sessionCookie(event.url), result.value.credential, {
      path: '/', httpOnly: true, secure: event.url.protocol === 'https:', sameSite: 'lax', maxAge: PREVIEW_SESSION_SECONDS
    });
    signals.signIn('session');
    redirect(303, '/');
  },
  enroll: async (event) => {
    const session = await driveSession(event);
    if (!session) return actionError(event, 'unauthorized', 'enroll');
    if (session.mode !== 'billing') redirect(303, '/');
    if (!session.paid.plan) return actionError(event, 'planRequired', 'enroll');
    const result = await session.enroll();
    if (!result.ok) return actionError(event, result.problem, 'enroll');
    redirect(303, '/');
  },
  upgrade: async (event) => {
    const session = await driveSession(event);
    if (!session) return actionError(event, 'unauthorized', 'upgrade');
    if (!session.paid || session.paid.plan) return actionError(event, 'checkoutUnavailable', 'upgrade');
    const result = await session.paid.checkout();
    if (!result.ok) return actionError(event, result.problem, 'upgrade');
    redirect(303, result.value, { external: [stripeCheckoutOrigin] });
  },
  signOut: async (event) => {
    const credential = event.cookies.get(sessionCookie(event.url));
    if (credential) await coreClient(event).signOut(credential);
    event.cookies.delete(sessionCookie(event.url), { path: '/' });
    redirect(303, '/');
  },
  folder: (event) => edit(event, 'folder'),
  rename: (event) => edit(event, 'rename'),
  move: (event) => edit(event, 'move'),
  trash: (event) => edit(event, 'trash'),
  delete: (event) => edit(event, 'delete'),
  discard: (event) => edit(event, 'discard')
};
