import { validId } from './entry-input';

const DOWNLOAD_MS = 15 * 60 * 1000;
const encoder = new TextEncoder();
const format = 'drive-export-v1';

function bytes(account: string, id: string, objectKey: string, expiresAt: number) {
  return encoder.encode(JSON.stringify([format, account, id, objectKey, expiresAt]));
}

export function linkKey(secret: string) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function exportLink(key: CryptoKey, account: string, id: string, objectKey: string, now: number, deleteAfter?: number) {
  const expiresAt = Math.min(now + DOWNLOAD_MS, deleteAfter ?? Infinity);
  const mac = await crypto.subtle.sign('HMAC', key, bytes(account, id, objectKey, expiresAt));
  const signature = Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return '/api/export/download?' + new URLSearchParams({ account, id, expires: String(expiresAt), signature });
}

export function readGrant(url: URL, now: number) {
  const { searchParams } = url;
  const account = searchParams.get('account');
  const id = searchParams.get('id');
  const expires = searchParams.get('expires');
  const signature = searchParams.get('signature');
  if (!account || account.length > 200 || !id || !validId(id) ||
      !expires || !/^\d{13}$/.test(expires) || !signature || !/^[0-9a-f]{64}$/.test(signature)) return;
  const expiresAt = Number(expires);
  if (expiresAt <= now || expiresAt > now + DOWNLOAD_MS) return;
  const mac = Uint8Array.from(signature.match(/../g)!, (byte) => Number.parseInt(byte, 16));
  return { account, id, expiresAt, mac };
}

export function verifyGrant(key: CryptoKey, grant: NonNullable<ReturnType<typeof readGrant>>, objectKey: string) {
  return crypto.subtle.verify('HMAC', key, grant.mac, bytes(grant.account, grant.id, objectKey, grant.expiresAt));
}
