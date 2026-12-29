import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { RequestEvent } from '@sveltejs/kit';
import { ok, problem } from '../src/lib/drive.ts';
import { beginCoreSignIn, checkSignInRate, finishCoreSignIn, type Grant } from '../src/lib/server/core-oidc.ts';

test('sign-in and callback quotas reject before handling credentials', async () => {
  for (const [operation, allowed, status] of [
    ['signin', true, null], ['signin', false, 429],
    ['signin-callback', true, null], ['signin-callback', false, 429],
    ['signin', undefined, 503]
  ] as const) {
    const sent = new Headers();
    const env = allowed === undefined ? {} : { SIGNIN_RATE_LIMIT: {
      async limit({ key }: { key: string }) {
        assert.equal(key, `drive.example.test:${operation}:192.0.2.1`);
        return { success: allowed };
      }
    } };
    const event = {
      request: new Request('https://drive.example.test', { headers: { 'cf-connecting-ip': '192.0.2.1' } }),
      locals: { env, requestId: 'fixture-request' },
      setHeaders: (headers: Record<string, string>) => new Headers(headers).forEach((value, name) => sent.set(name, value))
    } as unknown as RequestEvent;
    if (status) {
      await assert.rejects(checkSignInRate(event, operation), {
        status, body: { status, message: status === 429
          ? 'Too many sign-in requests. Try again in a minute.' : 'Sign-in is temporarily unavailable.',
        requestId: 'fixture-request' }
      });
    } else {
      await checkSignInRate(event, operation);
    }
    assert.equal(sent.get('retry-after'), status === 429 ? '60' : null);
  }
});

test('Drive binds the OIDC callback to its issuer, browser flow and verified core identity', async (t) => {
  const issuer = 'https://account.example.test';
  const origin = 'https://drive.example.test';
  const client = 'drive';
  const token = () => randomBytes(32).toString('base64url');
  const sub = token();
  const identity = { sub, account_id: 'a'.repeat(64), delete_after: null as number | null };
  const cookie = new Map<string, string>();
  const grants: Grant[] = [];
  const event = {
    url: new URL(origin),
    locals: { env: {
      DRIVE_CORE_SSO_ENABLED: 'true', DRIVE_LIFECYCLE_ENABLED: 'true',
      DRIVE_CORE_ISSUER: issuer, DRIVE_CORE_APP_ORIGIN: origin,
      DRIVE_CORE_CLIENT_ID: client, DRIVE_CORE_CLOSURE_KEY: token(), DRIVE_LIBRARY: {},
      DRIVE_CORE_SESSIONS: { getByName: () => ({ open(grant: Grant) { grants.push(grant); } }) }
    } },
    cookies: {
      set(name: string, value: string, options: Record<string, unknown>) {
        assert.deepEqual(options, {
          path: '/', httpOnly: true, secure: true, sameSite: 'lax', maxAge: 20 * 60
        });
        cookie.set(name, value);
      },
      get(name: string) { return cookie.get(name); },
      delete(name: string) { cookie.delete(name); }
    }
  } as unknown as RequestEvent;
  event.locals.env.DRIVE_PAID_PILOT_ENABLED = 'true';
  assert.deepEqual(await beginCoreSignIn(event), { ok: false, problem: 'unavailable' });
  assert.equal(cookie.size, 0);
  event.locals.env.DRIVE_PAID_PILOT_ENABLED = 'false';
  const invite = 'b'.repeat(64);
  const flow = await beginCoreSignIn(event, invite.toUpperCase());
  assert.ok(flow.ok);
  const authorization = new URL(flow.value.url);
  const params = authorization.searchParams;
  const flowCookie = '__Host-drive_oidc';
  const saved = cookie.get(flowCookie)!;
  const [state, nonce, verifier, proof] = saved.split('.');
  assert.equal(proof, createHash('sha256').update(invite).digest('hex'));
  assert.ok(!authorization.href.includes(proof));
  assert.ok(!saved.includes(invite));
  assert.equal(authorization.origin, issuer);
  assert.equal(params.get('state'), state);
  assert.equal(params.get('nonce'), nonce);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.get('code_challenge'), createHash('sha256').update(verifier).digest('base64url'));

  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture' };
  const sign = (claim: string) => new SignJWT({ nonce: claim }).setProtectedHeader({ alg: 'ES256', kid: 'fixture' })
    .setIssuer(issuer).setAudience(client).setSubject(sub).setIssuedAt().setExpirationTime('5m').sign(privateKey);
  let idToken = await sign(nonce);
  let session: typeof identity | null = identity;
  const code = token();
  const callback = new URL('/auth/callback', origin);
  callback.search = new URLSearchParams({ state, iss: issuer, code }).toString();
  const bearer = token();
  const fetch = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, issuer);
    if (url.pathname === '/token') {
      assert.equal(init?.redirect, 'manual');
      assert.deepEqual(Object.fromEntries(init?.body as URLSearchParams), {
        grant_type: 'authorization_code', client_id: client, redirect_uri: callback.origin + callback.pathname,
        code, code_verifier: verifier
      });
      return Response.json({ id_token: idToken, access_token: bearer, refresh_token: token(),
        token_type: 'Bearer', expires_in: 300 });
    }
    if (url.pathname === '/jwks.json') return Response.json({ keys: [jwk] });
    assert.equal(url.pathname, '/api/v1/account-session');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + bearer);
    return session ? Response.json(session) : new Response(null, { status: 401 });
  });
  let admissions = 0;
  let admitted = false;
  async function finish(change?: (query: URLSearchParams) => void) {
    const url = new URL(callback);
    change?.(url.searchParams);
    cookie.set(flowCookie, saved);
    const result = await finishCoreSignIn({ ...event, url }, async (verified, presented) => {
      assert.deepEqual(verified, identity);
      assert.equal(presented, proof);
      assert.equal(grants.length, 0);
      admissions++;
      return admitted ? ok(null) : problem('inviteUsed');
    });
    assert.equal(cookie.has(flowCookie), false);
    return result;
  }

  const rejected = { ok: false, problem: 'unauthorized' };
  assert.deepEqual(await finish(query => query.set('state', token())), rejected);
  assert.deepEqual(await finish(query => query.set('iss', origin)), rejected);
  assert.deepEqual(await finish(query => query.append('code', code)), rejected);
  assert.equal(fetch.mock.callCount(), 0);

  idToken = await sign(token());
  assert.deepEqual(await finish(), rejected);
  idToken = await sign(nonce);
  session = null;
  assert.deepEqual(await finish(), rejected);
  session = { ...identity, sub: token() };
  assert.deepEqual(await finish(), rejected);
  assert.equal(grants.length, 0);

  assert.equal(admissions, 0);
  session = identity;
  assert.deepEqual(await finish(), { ok: false, problem: 'inviteUsed' });
  assert.equal(grants.length, 0);
  admitted = true;
  const result = await finish();
  assert.ok(result.ok);
  assert.match(result.value, /^[a-zA-Z0-9_-]{43}$/);
  assert.equal(admissions, 2);
  assert.equal(grants.length, 1);
  assert.equal(grants[0].sub, sub);
  assert.equal(grants[0].tokens.access_token, bearer);

  // Signing in during the last days of a closed account's download window.
  identity.delete_after = Math.floor(Date.now() / 1000) + 86_400;
  grants.length = 0;
  assert.ok((await finish()).ok);
  assert.equal(grants[0].until, identity.delete_after * 1000, 'the session record goes with the account');
});
