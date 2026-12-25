import { createRemoteJWKSet, jwtVerify } from 'jose';
import { error, type RequestEvent } from '@sveltejs/kit';
import { withinRateLimit } from 'suite-web-shell/edge-security';
import type { WorkerEnv } from './core';
import { ok, problem, type Result } from '../drive.ts';
import { hexSecretPattern } from './secret.ts';
import { invitationProof } from './invitations.ts';

const FLOW_COOKIE = '__Host-drive_oidc';
const FLOW_SECONDS = 20 * 60;
export const CORE_SESSION_SECONDS = 7 * 24 * 60 * 60;
const CALLBACK = '/auth/callback';

export async function checkSignInRate(event: RequestEvent, operation: 'signin' | 'signin-callback') {
  const { request, locals: { env, requestId } } = event;
  const allowed = await withinRateLimit(env.SIGNIN_RATE_LIMIT, request, operation)
    .catch(() => error(503, { message: 'Sign-in is temporarily unavailable.', requestId }));
  if (!allowed) {
    event.setHeaders({ 'retry-after': '60' });
    error(429, { message: 'Too many sign-in requests. Try again in a minute.', requestId });
  }
}

export function opaque(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function accountId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export type UnixSeconds = number & { readonly __unit: 'unix_seconds' };

export function deadline(value: unknown): value is UnixSeconds {
  return typeof value === 'number' && Number.isSafeInteger(value * 1000) && Number.isInteger(value) && value > 0;
}

export function coreIssuer(env: WorkerEnv | undefined) {
  if (env?.DRIVE_CORE_SSO_ENABLED === 'true' && env.DRIVE_PAID_PILOT_ENABLED !== 'true') return configuredCoreIssuer(env);
}

export function configuredCoreIssuer(env: WorkerEnv | undefined) {
  const issuer = env?.DRIVE_CORE_ISSUER;
  if (!issuer) return;
  const url = new URL(issuer);
  if (url.protocol === 'https:' && url.origin === issuer) return url.origin;
  throw new Error('Invalid account issuer configuration');
}

function clientConfig(event: RequestEvent) {
  const env = event.locals.env;
  const issuer = coreIssuer(env);
  const origin = env?.DRIVE_CORE_APP_ORIGIN;
  const client = env?.DRIVE_CORE_CLIENT_ID;
  if (!issuer || !origin || env?.DRIVE_LIFECYCLE_ENABLED !== 'true' || !opaque(env.DRIVE_CORE_CLOSURE_KEY) || event.url.protocol !== 'https:' || event.url.origin !== origin ||
      !client || !/^[a-zA-Z0-9_-]{1,64}$/.test(client) || !env.DRIVE_CORE_SESSIONS || !env.DRIVE_LIBRARY) return;
  return { issuer, client, callback: origin + CALLBACK, sessions: env.DRIVE_CORE_SESSIONS };
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function randomToken() {
  return encode(crypto.getRandomValues(new Uint8Array(32)));
}

export function coreSignInEnabled(event: RequestEvent) {
  return !!clientConfig(event);
}

export async function beginCoreSignIn(event: RequestEvent, inviteCode?: string) {
  const config = clientConfig(event);
  if (!config) return problem('unavailable');
  const code = inviteCode?.trim().toLowerCase();
  if (code && !hexSecretPattern.test(code)) return problem('inviteInvalid');
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const challenge = encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const flow = [state, nonce, verifier];
  if (code) flow.push(await invitationProof(code));
  event.cookies.set(FLOW_COOKIE, flow.join('.'), {
    path: '/', httpOnly: true, secure: true, sameSite: 'lax', maxAge: FLOW_SECONDS
  });
  const url = new URL('/authorize', config.issuer);
  url.search = new URLSearchParams({
    response_type: 'code', scope: 'openid', client_id: config.client, redirect_uri: config.callback,
    state, nonce, code_challenge: challenge, code_challenge_method: 'S256'
  }).toString();
  return ok({ kind: 'redirect' as const, url: url.href });
}

type Tokens = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  id_token?: string;
};

export type CoreIdentity = { sub: string; account_id: string; delete_after: number | null };
export type Grant = { issuer: string; client: string; tokens: Tokens; expires: number; until: number; sub: string };

export function coreRequest(issuer: string, route: string, init?: RequestInit) {
  // Inspect the status locally so issuer redirects never forward credentials.
  return fetch(new URL(route, issuer), { ...init, redirect: 'manual', signal: AbortSignal.timeout(7000) });
}

export async function tokenGrant(issuer: string, parameters: URLSearchParams): Promise<Tokens | null> {
  const response = await coreRequest(issuer, '/token', { method: 'POST', body: parameters });
  const body = await response.json() as Partial<Tokens> & { error?: string; token_type?: string };
  if (response.status === 400 && body.error === 'invalid_grant') return null;
  if (response.status !== 200 || body.token_type !== 'Bearer' || !opaque(body.access_token) ||
      !opaque(body.refresh_token) || !Number.isInteger(body.expires_in) || body.expires_in! < 1 ||
      body.expires_in! > 300) throw new Error('Account token exchange failed');
  return body as Tokens;
}

export async function accountSession(issuer: string, token: string): Promise<CoreIdentity | null> {
  const response = await coreRequest(issuer, '/api/v1/account-session', {
    headers: { authorization: 'Bearer ' + token }
  });
  if (response.status === 401) return null;
  if (response.status !== 200) throw new Error('Account session service unavailable');
  const identity = await response.json() as CoreIdentity;
  if (!opaque(identity.sub) || !accountId(identity.account_id) ||
      !(identity.delete_after === null || deadline(identity.delete_after))) throw new Error('Invalid account session');
  return identity;
}

function one(params: URLSearchParams, name: string) {
  const values = params.getAll(name);
  if (values.length === 1) return values[0];
}

export async function finishCoreSignIn(
  event: RequestEvent, admit: (identity: CoreIdentity, proof?: string) => Promise<Result<null>>
): Promise<Result<string>> {
  const config = clientConfig(event);
  if (!config) return problem('unavailable');
  const [state, nonce, verifier, proof, extra] = (event.cookies.get(FLOW_COOKIE) ?? '').split('.');
  event.cookies.delete(FLOW_COOKIE, { path: '/' });
  const params = event.url.searchParams;
  const code = one(params, 'code');
  if (extra !== undefined || (proof !== undefined && !hexSecretPattern.test(proof)) || !opaque(state) || !opaque(nonce) || !opaque(verifier) ||
      state !== one(params, 'state') || one(params, 'iss') !== config.issuer ||
      params.has('error') || !opaque(code)) return problem('unauthorized');

  const issuedAfter = Date.now();
  const tokens = await tokenGrant(config.issuer, new URLSearchParams({
    grant_type: 'authorization_code', client_id: config.client, redirect_uri: config.callback,
    code, code_verifier: verifier
  }));
  if (!tokens?.id_token || tokens.id_token.length > 4096) return problem('unauthorized');
  const { payload } = await jwtVerify(tokens.id_token,
    createRemoteJWKSet(new URL('/jwks.json', config.issuer), { timeoutDuration: 7000 }), {
      issuer: config.issuer, audience: config.client, algorithms: ['ES256'],
      requiredClaims: ['sub', 'iat', 'exp', 'nonce'], maxTokenAge: '5m', clockTolerance: '5s'
    });
  if (payload.nonce !== nonce || payload.aud !== config.client || !opaque(payload.sub)) return problem('unauthorized');
  const identity = await accountSession(config.issuer, tokens.access_token);
  if (!identity || identity.sub !== payload.sub) return problem('unauthorized');

  const admitted = await admit(identity, proof);
  if (!admitted.ok) return admitted;

  // The session record must not outlast a closing account.
  const until = Math.min(issuedAfter + CORE_SESSION_SECONDS * 1000, (identity.delete_after ?? Infinity) * 1000);
  const credential = randomToken();
  const { access_token, refresh_token, expires_in } = tokens;
  await config.sessions.getByName(credential).open({
    issuer: config.issuer, client: config.client, tokens: { access_token, refresh_token, expires_in },
    expires: issuedAfter + expires_in * 1000, until, sub: identity.sub
  });
  return ok(credential);
}

export function coreSessionStore(event: RequestEvent, credential: string) {
  const config = clientConfig(event);
  if (config && opaque(credential)) return config.sessions.getByName(credential);
}

export function coreCloseUrl(event: RequestEvent) {
  const config = clientConfig(event);
  if (config) return config.issuer + '/account/close';
}
