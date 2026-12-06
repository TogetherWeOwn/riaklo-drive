// In-browser viewing is a positive allow-list. Only the extensions below are ever
// served inline, and the Content-Type always comes from this table, never from
// the stored bytes or a client-supplied value. Anything else (HTML, SVG, XML,
// scripts, unknown or missing extensions) keeps the attachment download.
export type ViewKind = 'image' | 'pdf' | 'text' | 'audio' | 'video';
export type Viewable = { kind: ViewKind; type: string };

const table: Record<ViewKind, Record<string, string>> = {
  image: {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', avif: 'image/avif'
  },
  pdf: { pdf: 'application/pdf' },
  // Plain text only: Markdown is shown as source and never rendered to HTML.
  text: {
    txt: 'text/plain; charset=utf-8', text: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
    markdown: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8',
    tsv: 'text/plain; charset=utf-8', json: 'text/plain; charset=utf-8', yaml: 'text/plain; charset=utf-8',
    yml: 'text/plain; charset=utf-8'
  },
  audio: {
    mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg',
    oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', weba: 'audio/webm'
  },
  video: {
    mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime'
  }
};

const byExtension = new Map<string, Viewable>(
  (Object.keys(table) as ViewKind[]).flatMap((kind) =>
    Object.entries(table[kind]).map(([extension, type]) => [extension, { kind, type }] as const))
);
const kindByType = new Map<string, ViewKind>(
  [...byExtension.values()].map(({ kind, type }) => [type, kind])
);

/** The most text one viewer page renders. Larger files show their first bytes. */
export const VIEW_TEXT_LIMIT = 256 * 1024;

export function viewable(name: string): Viewable | null {
  const dot = name.lastIndexOf('.');
  if (dot < 1) return null;
  return byExtension.get(name.slice(dot + 1).toLowerCase()) ?? null;
}

/** Same-origin source of the inline bytes. */
export function viewSource(id: string) {
  return `/api/view/${id}`;
}

// Every inline response is its own document policy. Nothing may script, fetch or
// be framed except as noted. Images and text are sandboxed to an opaque origin.
// Chromium refuses to draw its PDF viewer inside a CSP sandbox, and a sandboxed
// media document fails its own CORS check, so a PDF, audio or video file instead
// loses every fetch except its own media. A PDF may be framed only by the Drive viewer.
const sealed = "default-src 'none'; base-uri 'none'; form-action 'none'";
export function viewPolicy(kind: ViewKind) {
  switch (kind) {
    case 'pdf': return `${sealed}; object-src 'none'; frame-ancestors 'self'`;
    case 'audio':
    case 'video': return `${sealed}; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'`;
    case 'image': return `${sealed}; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox`;
    default: return `${sealed}; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox`;
  }
}

export function viewFrameOptions(kind: ViewKind) {
  return kind === 'pdf' ? 'SAMEORIGIN' : 'DENY';
}

/** Headers that make a response safe to render inline for one allow-listed type. */
export function inlineHeaders(name: string, view: Viewable) {
  return {
    'content-disposition': `inline; filename*=UTF-8''${encodeName(name)}`,
    'content-type': view.type,
    'content-security-policy': viewPolicy(view.kind),
    'x-content-type-options': 'nosniff',
    'x-frame-options': viewFrameOptions(view.kind)
  };
}

export function encodeName(name: string) {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
}

/**
 * Let the viewer page load its own file as media or an embedded PDF, and nothing else.
 * Chromium draws an embedded PDF in an inner viewer frame that `frame-src` governs, so a
 * policy that falls back to `default-src 'none'` leaves an empty box and never requests the
 * file. Only a PDF page gets `frame-src 'self'`, and the PDF response itself refuses every
 * frame except this origin's.
 */
export function allowViewerSources(policy: string, kind?: ViewKind) {
  const directives = new Map(policy.split(';').map((part) => {
    const [name, ...values] = part.trim().split(/\s+/);
    return [name, values] as const;
  }));
  directives.delete('');
  directives.set('media-src', ["'self'"]);
  directives.set('object-src', ["'self'"]);
  if (kind === 'pdf') directives.set('frame-src', ["'self'"]);
  return [...directives].map(([name, values]) => [name, ...values].join(' ')).join('; ');
}

/**
 * The shared edge layer locks every non-HTML response to `frame-ancestors 'none'`
 * and appends its own policy. Re-apply the view policy to inline responses so a
 * PDF can load in the viewer page and media is not blocked by the appended one.
 */
export function sealInlineView(headers: Headers) {
  const disposition = headers.get('content-disposition');
  const type = headers.get('content-type')?.toLowerCase();
  const kind = type ? kindByType.get(type) : undefined;
  if (!kind || !disposition?.startsWith('inline;')) return false;
  headers.set('content-security-policy', viewPolicy(kind));
  headers.set('x-frame-options', viewFrameOptions(kind));
  headers.set('x-content-type-options', 'nosniff');
  return true;
}

/**
 * Decode the first bytes of a text file for the viewer. Returns null when the
 * bytes are not text (a NUL byte or invalid UTF-8) so the page offers a download.
 */
export function readableText(bytes: Uint8Array, truncated: boolean): string | null {
  if (bytes.includes(0)) return null;
  // A cut can land inside one multi-byte character. Drop that incomplete tail.
  let end = bytes.length;
  if (truncated) {
    let back = 0;
    while (back < 3 && end - back > 0 && (bytes[end - back - 1] & 0xc0) === 0x80) back++;
    const lead = end - back - 1;
    if (lead >= 0) {
      const byte = bytes[lead];
      const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
      if (need > back + 1) end = lead;
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end));
  } catch {
    return null;
  }
}
