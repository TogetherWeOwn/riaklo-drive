import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { WorkerEnv } from './core';
import { hashSecret } from './secret.ts';

export async function authorizedOperator(request: Request, key: string | undefined) {
  if (!key || !/^[a-zA-Z0-9_-]{43,128}$/.test(key)) return false;
  const header = request.headers.get('authorization');
  if (!header || !/^Bearer [a-zA-Z0-9_-]{43,128}$/.test(header)) return false;
  const [presented, expected] = await Promise.all([hashSecret(header.slice(7)), hashSecret(key)]);
  const encode = new TextEncoder();
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean };
  return subtle.timingSafeEqual(encode.encode(presented), encode.encode(expected));
}

// The person signed in to the staff Access application, as an opaque subject. Core identifies support staff the same way.
export async function staffActor(request: Request, env: WorkerEnv) {
  const { DRIVE_STAFF_ACCESS_ISSUER: issuer, DRIVE_STAFF_ACCESS_AUD: audience } = env;
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!issuer || !/^https:\/\/[a-z\d-]+\.cloudflareaccess\.com$/.test(issuer) || !audience || !token) return null;
  try {
    const keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer), { timeoutDuration: 7000 });
    const { payload } = await jwtVerify(token, keys, {
      issuer, audience, algorithms: ['RS256'], requiredClaims: ['sub', 'email', 'iat', 'exp']
    });
    // A service token carries no email address, and no person can be named for it.
    return payload.email && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}
