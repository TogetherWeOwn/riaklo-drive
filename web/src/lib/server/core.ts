import { Abuse, isDisabled } from './abuse';
import { ok, problem, type CoreClient } from '#lib/drive.ts';
import { MAX_TRANSFER_BYTES } from '../transfer-limits';
import { validId } from './entry-input';
import { Library } from './library';
import { Lifecycle } from './lifecycle';
import { Transfers } from './transfers';
import { Signals } from './signals';
import { admitMember, enrollmentPaused } from './release-controls';
import { beginCoreSignIn, coreIssuer, coreSessionStore } from './core-oidc';
import { claimDriveSeat, hasActiveDriveSeat } from './invitations';
import type { CoreSession } from './core-session';
import { unwrap } from './http';
import { pilotConfig } from './paid-pilot';
import type { TransferUpload } from './transfer-upload';
import type { RequestEvent } from '@sveltejs/kit';
import type { PreviewMember, PreviewWorkspace } from './preview-workspace';

// These fixture IDs stand in for the account IDs supplied by the tagged core adapter.
const syntheticMembers = [
  { accountId: '4fb28b99-fb58-4396-8ca6-cc8450dee650', name: 'Preview account A' },
  { accountId: 'cf4ecb1b-6812-4244-a299-fcb65f6762db', name: 'Preview account B' }
];

export interface WorkerEnv {
  APP_NAME?: string;
  BETA_LIMITS_ENABLED?: string;
  BETA_INVITE_CAP?: string;
  BETA_MAX_FILE_BYTES?: string;
  ASSETS: Fetcher;
  CF_WEB_ANALYTICS_TOKEN?: string;
  GIT_SHA?: string;
  PREVIEW_HOST?: string;
  PREVIEW_KEY?: string;
  PREVIEW_SECOND_KEY?: string;
  PREVIEW_MODE?: string;
  DRIVE_CORE_SSO_ENABLED?: string;
  DRIVE_CORE_ISSUER?: string;
  DRIVE_CORE_APP_ORIGIN?: string;
  DRIVE_CORE_CLIENT_ID?: string;
  DRIVE_CORE_CLOSURE_KEY?: string;
  DRIVE_INVITE_OPERATOR_KEY?: string;
  DRIVE_CORE_SESSIONS?: DurableObjectNamespace<CoreSession>;
  DRIVE_PAID_PILOT_ENABLED?: string;
  CORE_BILLING?: Fetcher;
  CORE_BILLING_ORIGIN?: string;
  CORE_BILLING_FIRST_TOKEN?: string;
  CORE_BILLING_SECOND_TOKEN?: string;
  DRIVE_LIBRARY?: D1Database;
  DRIVE_STORAGE?: Fetcher;
  DRIVE_BETA_SHARES_ENABLED?: string;
  DRIVE_EXPORT_KEY?: string;
  DRIVE_LIFECYCLE_ENABLED?: string;
  DRIVE_MAIL_SAVE_ENABLED?: string;
  DRIVE_MAIL_SAVE_KEY?: string;
  DRIVE_ENROLLMENT_PAUSED?: string;
  DRIVE_READ_ONLY?: string;
  DRIVE_SEARCH_ENABLED?: string;
  DRIVE_SIGNALS?: AnalyticsEngineDataset;
  DRIVE_ABUSE_ENABLED?: string;
  DRIVE_ABUSE_OPERATOR_KEY?: string;
  DRIVE_ABUSE_NOTIFY_URL?: string;
  DRIVE_ABUSE_NOTIFY_KEY?: string;
  DRIVE_MEMBER_NOTICE_URL?: string;
  DRIVE_MEMBER_NOTICE_KEY?: string;
  DRIVE_STAFF_ACCESS_ISSUER?: string;
  DRIVE_STAFF_ACCESS_AUD?: string;
  DRIVE_UPLOADS?: DurableObjectNamespace<TransferUpload>;
  PREVIEW_WORKSPACES?: DurableObjectNamespace<PreviewWorkspace>;
  SUPPORT_DB?: D1Database;
  SUPPORT_RATE_LIMIT?: RateLimit;
  SIGNIN_RATE_LIMIT?: RateLimit;
}

export function sessionCookie(url: URL) {
  return url.protocol === 'https:' ? '__Host-drive_session' : 'drive_session';
}

function workspaceCredential(namespace: DurableObjectNamespace<PreviewWorkspace>, credential: string) {
  const match = /^([\da-f]{64})\.([\da-f-]{36})$/.exec(credential);
  if (!match || !validId(match[2])) return;
  let id: DurableObjectId;
  try {
    id = namespace.idFromString(match[1]);
  } catch {
    return;
  }
  return { workspace: namespace.get(id), secret: match[2] };
}

function betaInteger(value: string | undefined, max: number) {
  const size = value && /^\d+$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(size) && size > 0 && size <= max ? size : undefined;
}

function testHost(host: string) {
  return host === '127.0.0.1' || host === 'localhost' || /^ts-[a-z\d-]+\.[a-z\d-]+\.workers\.dev$/.test(host);
}

const previewKeyLength = (key: string | undefined) => !!key && key.length >= 16 && key.length <= 128;

// A library preview, with its two synthetic members, runs only on the local or workers.dev test host in PREVIEW_HOST.
export function libraryPreviewSite(env: WorkerEnv) {
  return env.PREVIEW_MODE === 'library' && !!env.PREVIEW_HOST && testHost(env.PREVIEW_HOST) &&
    previewKeyLength(env.PREVIEW_KEY) && previewKeyLength(env.PREVIEW_SECOND_KEY) && env.PREVIEW_SECOND_KEY !== env.PREVIEW_KEY;
}

function previewConfig(event: RequestEvent) {
  const env = event.locals.env;
  const host = event.url.hostname;
  if (host === env?.PREVIEW_HOST && testHost(host) && env.PREVIEW_KEY &&
      env.PREVIEW_KEY.length >= 16 && env.PREVIEW_KEY.length <= 128) {
    const namespace = env.PREVIEW_WORKSPACES;
    if (!namespace) return;
    if (env.BETA_LIMITS_ENABLED !== undefined &&
        env.BETA_LIMITS_ENABLED !== 'true' && env.BETA_LIMITS_ENABLED !== 'false') return;
    if (env.DRIVE_PAID_PILOT_ENABLED !== undefined &&
        env.DRIVE_PAID_PILOT_ENABLED !== 'true' && env.DRIVE_PAID_PILOT_ENABLED !== 'false') return;
    const betaEnabled = env.BETA_LIMITS_ENABLED === 'true';
    const paidEnabled = env.DRIVE_PAID_PILOT_ENABLED === 'true';
    if ((betaEnabled || paidEnabled) && env.PREVIEW_MODE !== 'library') return;
    if (paidEnabled && env.DRIVE_ABUSE_ENABLED === 'true') return;
    if (env.PREVIEW_MODE === 'library') {
      const second = env.PREVIEW_SECOND_KEY;
      if (!env.DRIVE_LIBRARY || !second || second.length < 16 || second.length > 128 || second === env.PREVIEW_KEY) return;
      const inviteCap = betaInteger(env.BETA_INVITE_CAP, Number.MAX_SAFE_INTEGER);
      const maxFileBytes = betaInteger(env.BETA_MAX_FILE_BYTES, MAX_TRANSFER_BYTES);
      const beta = betaEnabled && inviteCap && maxFileBytes ? { inviteCap, maxFileBytes } : null;
      if (betaEnabled && (!beta || !env.DRIVE_UPLOADS || !env.DRIVE_STORAGE)) return;
      const paid = paidEnabled && event.url.protocol === 'https:'
        ? pilotConfig(host, env.CORE_BILLING, env.CORE_BILLING_ORIGIN, env.CORE_BILLING_FIRST_TOKEN, env.CORE_BILLING_SECOND_TOKEN) : undefined;
      if (paidEnabled && (!paid || !beta || env.DRIVE_LIFECYCLE_ENABLED !== 'true' || !validExportKey(env.DRIVE_EXPORT_KEY))) return;
      return { namespace, key: env.PREVIEW_KEY, library: { db: env.DRIVE_LIBRARY, second, beta, paid } };
    }
    if (env.PREVIEW_MODE === undefined) return { namespace, key: env.PREVIEW_KEY };
  }
}

export function previewWorkspace(event: RequestEvent) {
  const config = previewConfig(event);
  const credential = event.cookies.get(sessionCookie(event.url));
  return config && !config.library && credential ? workspaceCredential(config.namespace, credential)?.workspace : undefined;
}

export function coreClient(event: RequestEvent): Omit<CoreClient, 'session'> & { session(credential: string): Promise<PreviewMember | null> } {
  const config = previewConfig(event);
  if (!config) {
    return {
      async signIn({ inviteCode }) { return beginCoreSignIn(event, inviteCode); },
      async session(credential) {
        const config = libraryConfig(event);
        const identity = await coreSessionStore(event, credential)?.identity();
        if (!config || !identity || !await hasActiveDriveSeat(config.db, identity.account_id)) return null;
        if (identity.delete_after !== null) {
          const signals = new Signals(event.locals.env.DRIVE_SIGNALS);
          await new Lifecycle(config.db, identity.account_id, signals).recordCoreClosure(identity.delete_after * 1000);
        }
        return { accountId: identity.account_id, name: 'Your account' };
      },
      async signOut(credential) { await coreSessionStore(event, credential)?.close(); }
    };
  }
  const { namespace, library } = config;
  return {
    async signIn({ previewKey }) {
      if (!previewKey || previewKey.length > 128) return problem('forbidden');
      const encoder = new TextEncoder();
      const [provided, expected, second] = await Promise.all([
        crypto.subtle.digest('SHA-256', encoder.encode(previewKey)),
        crypto.subtle.digest('SHA-256', encoder.encode(config.key)),
        library && crypto.subtle.digest('SHA-256', encoder.encode(library.second))
      ]);
      // Workerd adds the fixed-length comparison to Web Crypto.
      const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean };
      const firstMatch = subtle.timingSafeEqual(provided, expected);
      const secondMatch = second && subtle.timingSafeEqual(provided, second);
      if (!firstMatch && !secondMatch) return problem('forbidden');
      let member: PreviewMember | undefined = library ? syntheticMembers[firstMatch ? 0 : 1] : undefined;
      const paused = enrollmentPaused(event);
      if (member && library?.paid) {
        const pilotSlot = firstMatch ? 'first' : 'second';
        const grant = await library.paid.entitlement(pilotSlot).catch(() => null);
        if (!grant) return problem('billingUnavailable');
        member = { name: member.name, accountId: grant.accountId, pilotSlot };
        if (await isDisabled(library.db, 'account', member.accountId)) return problem('forbidden');
        if (grant.plan && library.beta) {
          const result = await enrollPaid(event, new Library(library.db, member.accountId), library.beta.inviteCap);
          if (!result.ok) return result;
        }
      } else if (member && library) {
        if (await isDisabled(library.db, 'account', member.accountId)) return problem('forbidden');
        if (paused && !await admitMember(library.db, member.accountId, true)) return problem('enrollmentPaused');
        if (library.beta) {
          const members = new Library(library.db, member.accountId);
          if (paused) {
            if (!await members.enrolled()) return problem('enrollmentPaused');
          } else if (!await members.enroll(library.beta.inviteCap)) {
            return problem('cohortFull');
          }
        }
        if (!paused) await admitMember(library.db, member.accountId, false);
      } else if (paused) {
        // The temporary workspace is created anew on each key-based sign-in.
        return problem('enrollmentPaused');
      }
      const id = namespace.newUniqueId();
      const secret = crypto.randomUUID();
      await namespace.get(id).open(secret, member);
      return ok({ kind: 'session' as const, credential: `${id.toString()}.${secret}` });
    },
    async session(credential) {
      const session = workspaceCredential(namespace, credential);
      if (!session) return null;
      const member = await session.workspace.session(session.secret, !!library);
      if (member && !!member.pilotSlot !== !!library?.paid) return null;
      if (member && library) {
        const files = new Library(library.db, member.accountId, new Signals(event.locals.env.DRIVE_SIGNALS));
        if (!await files.previewAccess(!!library.beta && !library.paid)) return null;
      }
      return member;
    },
    async signOut(credential) {
      const session = workspaceCredential(namespace, credential);
      await session?.workspace.close(session.secret);
    }
  };
}

export function isPreview(event: RequestEvent): boolean {
  return !!previewConfig(event);
}

async function enrollPaid(event: RequestEvent, files: Library, cap: number) {
  if (enrollmentPaused(event)) return await files.enrolled() ? ok(null) : problem('enrollmentPaused');
  return await files.enroll(cap) ? ok(null) : problem('cohortFull');
}

export async function driveSession(event: RequestEvent) {
  const cookie = sessionCookie(event.url);
  const credential = event.cookies.get(cookie);
  if (!credential) return null;
  const member = await coreClient(event).session(credential);
  if (!member) {
    event.cookies.delete(cookie, { path: '/' });
    return null;
  }
  if (!event.locals.signedIn) {
    event.locals.signedIn = true;
    event.setHeaders({ 'x-drive-signed-in': 'true' });
  }
  const config = libraryConfig(event);
  if (config) {
    const env = event.locals.env;
    const signals = new Signals(env?.DRIVE_SIGNALS);
    const files = new Library(config.db, member.accountId, signals);
    const pilot = config.paid;
    const slot = member.pilotSlot;
    let paid = null;
    if (pilot && slot) {
      const grant = await pilot.entitlement(slot).catch(() => null);
      if (!grant || grant.accountId !== member.accountId) return unwrap(problem('billingUnavailable'), event);
      paid = {
        plan: grant.plan,
        canExport: grant.canExport,
        storageBytes: grant.storageBytes,
        checkout: () => pilot.checkout(slot).catch(() => problem('billingUnavailable'))
      };
      if ((!grant.plan && !grant.canExport) || !await files.enrolled()) {
        const cap = config.beta && 'inviteCap' in config.beta ? config.beta.inviteCap : undefined;
        return { mode: 'billing' as const, paid, enroll: () => grant.plan && cap
          ? enrollPaid(event, files, cap) : Promise.resolve(problem('forbidden')) };
      }
    }
    const uploads = env?.DRIVE_UPLOADS && env.DRIVE_STORAGE
      ? new Transfers(member.accountId, files, env.DRIVE_UPLOADS, env.DRIVE_STORAGE, config.beta?.maxFileBytes, paid?.storageBytes)
      : undefined;
    const lifecycle = env?.DRIVE_LIFECYCLE_ENABLED === 'true' && uploads ? new Lifecycle(config.db, member.accountId, signals) : undefined;
    return { mode: 'library' as const, member, files, uploads, lifecycle, paid };
  }
  const files = previewWorkspace(event);
  return files ? { mode: 'transfers' as const, member, files, uploads: files, paid: null } : null;
}

export async function activeSession(event: RequestEvent) {
  const session = await driveSession(event);
  return session?.mode === 'billing' ? null : session;
}

function validExportKey(key?: string): key is string {
  return !!key && /^[A-Za-z0-9_-]{43,128}$/.test(key);
}

function libraryConfig(event: RequestEvent) {
  const preview = previewConfig(event);
  if (preview) return preview.library;
  const env = event.locals.env;
  const db = env?.DRIVE_LIBRARY;
  if (!db || env.DRIVE_CORE_APP_ORIGIN !== event.url.origin || !coreIssuer(env)) return;
  if (env.BETA_LIMITS_ENABLED !== 'true') return { db, beta: null, paid: undefined };
  const maxFileBytes = betaInteger(env.BETA_MAX_FILE_BYTES, MAX_TRANSFER_BYTES);
  if (!maxFileBytes || !env.DRIVE_UPLOADS || !env.DRIVE_STORAGE) return;
  return { db, beta: { maxFileBytes }, paid: undefined };
}

export async function admitCoreMember(event: RequestEvent, accountId: string, closing: boolean, proof?: string) {
  const config = libraryConfig(event);
  if (!config) return problem('unavailable');
  return claimDriveSeat(config.db, accountId, closing || enrollmentPaused(event), proof);
}

export function exportKey(event: RequestEvent) {
  const env = event.locals.env;
  const key = env?.DRIVE_EXPORT_KEY;
  if (env?.DRIVE_LIFECYCLE_ENABLED === 'true' && libraryConfig(event) && validExportKey(key)) return key;
}

export function shareConfig(event: RequestEvent) {
  const env = event.locals.env;
  const library = libraryConfig(event);
  if (env?.DRIVE_BETA_SHARES_ENABLED === 'true' && env.DRIVE_ABUSE_ENABLED === 'true' && library && env.DRIVE_STORAGE) {
    return { db: library.db, storage: env.DRIVE_STORAGE };
  }
}
export function abuseFor(event: RequestEvent) {
  const env = event.locals.env;
  const library = libraryConfig(event);
  if (env?.DRIVE_ABUSE_ENABLED === 'true' && library && env.DRIVE_STORAGE) {
    return new Abuse(library.db);
  }
}

export function isSyntheticMember(id: string) {
  return syntheticMembers.some(({ accountId }) => accountId === id);
}
