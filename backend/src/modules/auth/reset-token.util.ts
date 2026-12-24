import { createHash } from 'crypto';

/**
 * How a reset token is stored. The token is 32 random bytes, so there is nothing
 * to guess and a slow hash protects nothing. A plain digest can be looked up by
 * index, where a salted one had to be compared against every pending request.
 */
export function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
