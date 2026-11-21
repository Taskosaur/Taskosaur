import { randomUUID } from 'crypto';
import { extname } from 'path';

/**
 * How uploaded bytes are allowed to come back out of the server.
 *
 * Uploads land in a folder any authenticated user can write to, and
 * GET /api/uploads/:folder/:filename is @Public(). The bytes used to be piped
 * back with no Content-Type at all and no X-Content-Type-Options, so a browser
 * sniffed the body and happily rendered an uploaded <html><script> as HTML. In
 * the default deployment the SPA and the API share one origin and the SPA keeps
 * its bearer token in localStorage, so that script ran on the app origin and
 * could read the token of anyone who opened the link.
 *
 * The rule here is that the server decides the type, never the uploader, and
 * that anything it is not confident about is sent as an opaque download. The
 * upload side is deliberately not restricted: task attachments are
 * general-purpose, and people legitimately attach .html, .svg and .zip files.
 * Storing them is fine. Rendering them on our origin is not.
 */

/**
 * Extension to Content-Type. Anything absent is served as an opaque download,
 * so adding an entry is what makes a type servable, never the uploader's claim.
 */
const CONTENT_TYPE_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  md: 'text/markdown',
  json: 'application/json',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  mp4: 'video/mp4',
  webm: 'video/webm',
  ogg: 'video/ogg',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

export const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/**
 * Types a browser may render in place. Deliberately no text/html, no
 * image/svg+xml, no XML, no CSS and no JavaScript: each of those can carry
 * script that would then run on this origin. They are still served, as
 * downloads.
 */
const INLINE_SAFE_CONTENT_TYPES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'application/pdf',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
  'text/plain',
]);

/** Text that is safe to show as long as it is shown as plain text. */
const RENDER_AS_PLAIN_TEXT = new Set<string>([
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/xml',
  'text/xml',
  'text/css',
  'text/javascript',
  'application/javascript',
]);

export function extensionOf(fileName: string): string {
  return extname(fileName || '')
    .replace(/^\./, '')
    .toLowerCase();
}

/** The Content-Type this server is willing to declare for a stored file. */
export function contentTypeFor(fileNameOrKey: string): string {
  return CONTENT_TYPE_BY_EXTENSION[extensionOf(fileNameOrKey)] || DEFAULT_CONTENT_TYPE;
}

export function isInlineSafe(contentType: string): boolean {
  return INLINE_SAFE_CONTENT_TYPES.has((contentType || '').split(';')[0].trim().toLowerCase());
}

/**
 * The Content-Type to use when a caller wants to preview a file in place.
 * Returns null when the file must not be rendered at all.
 */
export function previewContentTypeFor(declaredType: string): string | null {
  const type = (declaredType || '').split(';')[0].trim().toLowerCase();

  if (INLINE_SAFE_CONTENT_TYPES.has(type)) {
    return type === 'text/plain' ? 'text/plain; charset=utf-8' : type;
  }

  // Readable, but only once the browser is told it is not markup.
  if (RENDER_AS_PLAIN_TEXT.has(type)) {
    return 'text/plain; charset=utf-8';
  }

  return null;
}

/**
 * Applies the headers that decide how the bytes are interpreted.
 *
 * Headers a caller has already set are left alone, so routes that know more
 * about the file than its extension keep their own Content-Type and
 * disposition. nosniff is set unconditionally: it is never wrong, and it is
 * what stops a browser second-guessing the type we just declared.
 */
export function applyDownloadHeaders(
  res: {
    getHeader(name: string): number | string | string[] | undefined;
    setHeader(name: string, value: string): void;
  },
  fileNameOrKey: string,
): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const declared = res.getHeader('Content-Type');
  const contentType =
    typeof declared === 'string' && declared.length > 0 ? declared : contentTypeFor(fileNameOrKey);

  if (declared === undefined) {
    res.setHeader('Content-Type', contentType);
  }

  if (res.getHeader('Content-Disposition') === undefined) {
    const disposition = isInlineSafe(contentType) ? 'inline' : 'attachment';
    res.setHeader('Content-Disposition', `${disposition}; filename="${baseNameOf(fileNameOrKey)}"`);
  }
}

function baseNameOf(fileNameOrKey: string): string {
  const base = (fileNameOrKey || '').split('/').pop() || 'download';
  // Quotes and control characters would let a filename break out of the header.
  return base.replace(/["\\\r\n]/g, '_');
}

/**
 * The name a file is stored under.
 *
 * The uploader used to choose this, which meant two people uploading
 * "avatar.png" collided and either could overwrite the other's file. The
 * extension is kept because that is what the served Content-Type is derived
 * from; the display name is stored separately by the callers that need one.
 */
export function storedFileNameFor(originalName: string): string {
  const extension = extensionOf(originalName);
  return extension ? `${randomUUID()}.${extension}` : randomUUID();
}
