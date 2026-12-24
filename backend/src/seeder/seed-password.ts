import { randomBytes } from 'crypto';

let generated: string | undefined;

/**
 * The password for seeded accounts: SEED_PASSWORD when the operator sets one,
 * otherwise a random value that is the same for one run and printed at its end.
 * It is never a constant, because an administrator with a documented password is
 * an open door on any instance that was ever seeded.
 */
export function getSeedPassword(): string {
  const configured = process.env.SEED_PASSWORD?.trim();
  if (configured) return configured;
  generated ??= randomBytes(12).toString('base64url');
  return generated;
}

/** Tell the operator how to sign in, only when accounts were really created. */
export function announceSeedPassword(createdEmails: string[]): void {
  if (createdEmails.length === 0) return;
  console.log(`🔑 Password for ${createdEmails.join(', ')}:`);
  console.log(
    process.env.SEED_PASSWORD?.trim()
      ? '   the value of SEED_PASSWORD'
      : `   ${getSeedPassword()}   (generated, shown once; change it after signing in)`,
  );
}
