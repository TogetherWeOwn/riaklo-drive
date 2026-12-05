export const hexSecretPattern = /^[a-f0-9]{64}$/;

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function randomHexSecret() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function hashSecret(key: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return hex(new Uint8Array(digest));
}
