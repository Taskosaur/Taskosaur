/**
 * Values this repository has published as examples or built-in defaults. Anyone
 * can read them, so a deployment using one has no secret at all.
 */
export const PUBLISHED_ENCRYPTION_KEYS = [
  'default-key-for-development-only',
  'Nj9vBnl9xBzZFwPAHe2FTq0x7H1cNeAuuYkqu45r4kP4DAoR',
] as const;

const PUBLISHED_VALUES = new Set<string>([
  ...PUBLISHED_ENCRYPTION_KEYS,
  'jq2Npnpp0pl9tuKowA1opDBXtjgsrxxOm87rNEgFv5SYAnzF',
  'evbRTnQhWPqpgZSoVA4uQXKuFjw0UdtmYrvJaGdj6xlxbZp9',
  'your-jwt-secret-key-change-this',
  'your-refresh-secret-key-change-this-too',
  'your-64-character-hex-encryption-key-change-this-to-random-value',
  'your-64-character-hex-encryption-key-change-this',
  'your-secure-jwt-secret-minimum-32-characters',
  'your-secure-refresh-secret-minimum-32-characters',
  'your-secure-production-jwt-secret',
  'your-secure-production-refresh-secret',
]);

const REQUIRED = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'ENCRYPTION_KEY'] as const;

/**
 * Refuse to start in production on a missing or published secret. A warning in
 * the log is not enough: the application would run, sign sessions and store
 * credentials, and nothing would look wrong.
 */
export function assertProductionSecrets<T extends Record<string, unknown>>(env: T): T {
  if (env.NODE_ENV !== 'production') return env;

  const problems = REQUIRED.flatMap((name) => {
    const raw = env[name];
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) return [`${name} is not set`];
    if (PUBLISHED_VALUES.has(value)) return [`${name} is a published example value`];
    return [];
  });
  if (problems.length === 0) return env;

  throw new Error(
    `Refusing to start in production: ${problems.join('; ')}. ` +
      'Generate a value for each with "openssl rand -hex 32". Credentials already stored under ' +
      'a published ENCRYPTION_KEY stay readable after you change it, but treat them as exposed ' +
      'and replace them.',
  );
}
