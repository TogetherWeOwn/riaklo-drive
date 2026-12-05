import { encodeName, inlineHeaders, type Viewable } from '../view.ts';

export type ByteRange = { start: number; end: number };

export async function downloadEtag(objectKey: string, name: string, inlineType?: string) {
  // Published storage keys are never overwritten. Include the attachment name
  // so a rename also replaces cached Content-Disposition metadata. An inline
  // view adds its served type because a rename can change the extension's type.
  const identity = new TextEncoder().encode(JSON.stringify(inlineType ? [objectKey, name, inlineType] : [objectKey, name]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', identity));
  return '"' + Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') + '"';
}

export function matchesDownloadEtag(value: string | null, etag: string) {
  if (value === '*') return true;
  if (!value) return false;
  // A quoted opaque tag may itself contain a comma.
  const elements = value.matchAll(/(?:^|,)[\t ]*(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")[\t ]*(?=,|$)/g);
  return Array.from(elements).some(([, tag]) => tag === etag);
}

// Only a single byte range is supported. Ignore unsupported units and malformed
// or multipart ranges. A valid range with no available bytes returns null.
export function downloadRange(value: string | null, size: number): ByteRange | null | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value ?? '');
  if (!match || (!match[1] && !match[2])) return;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return size && suffix ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }

  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : Infinity;
  if (end < start) return;
  if (start >= size) return null;
  return { start, end: Math.min(size - 1, end) };
}

// Only an allow-listed type is ever shown in the browser; every other type,
// including HTML and SVG, is sent as an opaque, sandboxed attachment.
export function fileHeaders(name: string, inline?: Viewable | null) {
  return new Headers(inline ? inlineHeaders(name, inline) : {
    'content-disposition': `attachment; filename*=UTF-8''${encodeName(name)}`,
    'content-type': 'application/octet-stream',
    'content-security-policy': "default-src 'none'; sandbox"
  });
}
