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
