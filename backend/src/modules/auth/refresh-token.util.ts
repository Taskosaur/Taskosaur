import { createHash, timingSafeEqual } from 'crypto';

/**
 * How a refresh token is stored. Whoever holds the token can renew a session, so
 * the database keeps only its digest, the same way reset tokens are kept. The
 * token is a signed JWT with nothing in it to guess, so a slow hash adds nothing.
 */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Rows written before tokens were hashed hold the token itself. They match
 * nothing here, which signs those sessions out once instead of trusting a value
 * that may have been read.
 */
export function refreshTokenMatches(token: string, storedHash: string | null): boolean {
  if (!storedHash) return false;
  const presented = Buffer.from(hashRefreshToken(token));
  const stored = Buffer.from(storedHash);
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}
