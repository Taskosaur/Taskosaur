import { createHash } from 'crypto';
import * as fs from 'fs';
import { join } from 'path';
import helmet from 'helmet';

const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)([^>]*)>([\s\S]*?)<\/script>/gi;

/**
 * Hashes of the inline scripts in the exported frontend.
 *
 * The export carries one small inline script per page, the one that applies the
 * saved theme before first paint. Allowing it by hash keeps every other inline
 * script blocked, and reading the pages that are actually served means the
 * policy follows the bundle when that script changes.
 */
export function inlineScriptHashes(publicDir: string | null): string[] {
  if (!publicDir || !fs.existsSync(publicDir)) return [];
  const hashes = new Set<string>();
  for (const entry of fs.readdirSync(publicDir, { recursive: true, encoding: 'utf8' })) {
    if (!entry.endsWith('.html')) continue;
    const html = fs.readFileSync(join(publicDir, entry), 'utf8');
    for (const [, attributes, body] of html.matchAll(INLINE_SCRIPT)) {
      if (/type="application\/json"/i.test(attributes) || !body) continue;
      hashes.add(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
    }
  }
  return [...hashes];
}

/** The API and socket origins the frontend was built to call, when they are not this one. */
function connectOrigins(): string[] {
  const origins = new Set<string>();
  for (const value of [process.env.NEXT_PUBLIC_API_BASE_URL, process.env.NEXT_PUBLIC_SOCKET_URL]) {
    try {
      const { origin } = new URL(value ?? '');
      origins.add(origin);
      origins.add(origin.replace(/^http/, 'ws'));
    } catch {
      // unset or relative, which 'self' already covers
    }
  }
  return [...origins];
}

/**
 * Security headers for every response.
 *
 * Styles stay 'unsafe-inline' because the interface sets style attributes, and
 * a style cannot run code. Images may come from anywhere: avatars, storage
 * links and markdown all point at other hosts. upgrade-insecure-requests is
 * left out because an instance on a local network is often served over plain
 * HTTP, where it would break every asset.
 *
 * The resource policy is cross-origin because in development the interface runs
 * on port 3001 and loads avatars from the API on port 3000.
 */
export function securityHeaders(publicDir: string | null = null) {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        connectSrc: ["'self'", ...connectOrigins()],
        fontSrc: ["'self'", 'data:'],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
        frameSrc: ["'self'", 'blob:', 'https:'],
        imgSrc: ["'self'", 'data:', 'blob:', 'http:', 'https:'],
        mediaSrc: ["'self'", 'blob:', 'http:', 'https:'],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'", ...inlineScriptHashes(publicDir)],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        workerSrc: ["'self'", 'blob:'],
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });
}
