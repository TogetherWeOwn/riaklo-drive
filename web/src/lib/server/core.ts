import { ok, problem, type CoreClient } from '$lib/drive';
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

export const sessionCookie = 'drive_session';

function stub(namespace: DurableObjectNamespace<PreviewWorkspace>, credential: string) {
  if (!/^[\da-f]{64}$/.test(credential)) return;
  return namespace.get(namespace.idFromString(credential));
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
  const credential = event.cookies.get(sessionCookie);
  return namespace && credential ? stub(namespace, credential) : undefined;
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
      await namespace.get(id).open();
      return ok({ kind: 'session' as const, credential: id.toString() });
    },
    async session(credential) {
      const workspace = stub(namespace, credential);
      const member = await workspace?.session();
      return workspace && member ? { member, files: workspace } : null;
    },
    async signOut(credential) {
      await stub(namespace, credential)?.close();
    }
  };
}

export function isPreview(event: RequestEvent): boolean {
  return !!previewNamespace(event);
}

export async function activeSession(event: RequestEvent) {
  const credential = event.cookies.get(sessionCookie);
  return credential ? coreClient(event).session(credential) : null;
}
