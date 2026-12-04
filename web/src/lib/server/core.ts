import { ok, problem, type CoreClient } from '$lib/drive';
import { validId } from './preview-files';
import type { RequestEvent } from '@sveltejs/kit';
import type { PreviewWorkspace } from './preview-workspace';

export interface WorkerEnv {
  APP_NAME?: string;
  ASSETS: Fetcher;
  CF_WEB_ANALYTICS_TOKEN?: string;
  GIT_SHA?: string;
  PREVIEW_HOST?: string;
  PREVIEW_KEY?: string;
  PREVIEW_WORKSPACES?: DurableObjectNamespace<PreviewWorkspace>;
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

function previewNamespace(event: RequestEvent) {
  const env = event.platform?.env;
  const host = event.url.hostname;
  const local = host === '127.0.0.1' || host === 'localhost';
  const testSite = /^ts-[a-z\d-]+\.[a-z\d-]+\.workers\.dev$/.test(host);
  if (host === env?.PREVIEW_HOST && (local || testSite) && env.PREVIEW_KEY && env.PREVIEW_KEY.length >= 16) {
    return env.PREVIEW_WORKSPACES;
  }
}

export function previewWorkspace(event: RequestEvent) {
  const namespace = previewNamespace(event);
  const credential = event.cookies.get(sessionCookie(event.url));
  return namespace && credential ? workspaceCredential(namespace, credential)?.workspace : undefined;
}

export function coreClient(event: RequestEvent): CoreClient {
  const namespace = previewNamespace(event);
  if (!namespace) {
    // Replace this adapter when the shared issuer and S3-backed file operations are available.
    return {
      async signIn() { return problem('unavailable'); },
      async session() { return null; },
      async signOut() {}
    };
  }
  return {
    async signIn({ previewKey }) {
      if (!previewKey || previewKey.length > 128) return problem('forbidden');
      const encoder = new TextEncoder();
      const [provided, expected] = await Promise.all([
        crypto.subtle.digest('SHA-256', encoder.encode(previewKey)),
        crypto.subtle.digest('SHA-256', encoder.encode(event.platform?.env.PREVIEW_KEY))
      ]);
      // Workerd adds the fixed-length comparison to Web Crypto.
      const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean };
      if (!subtle.timingSafeEqual(provided, expected)) return problem('forbidden');
      const id = namespace.newUniqueId();
      const secret = crypto.randomUUID();
      await namespace.get(id).open(secret);
      return ok({ kind: 'session' as const, credential: `${id.toString()}.${secret}` });
    },
    async session(credential) {
      const session = workspaceCredential(namespace, credential);
      if (!session) return null;
      const member = await session.workspace.session(session.secret);
      return member ? { member, files: session.workspace } : null;
    },
    async signOut(credential) {
      const session = workspaceCredential(namespace, credential);
      await session?.workspace.close(session.secret);
    }
  };
}

export function isPreview(event: RequestEvent): boolean {
  return !!previewNamespace(event);
}

export async function activeSession(event: RequestEvent) {
  const cookie = sessionCookie(event.url);
  const credential = event.cookies.get(cookie);
  if (!credential) return null;
  const session = await coreClient(event).session(credential);
  if (!session) event.cookies.delete(cookie, { path: '/' });
  return session;
}
