/** Keys that hold something a person could sign in or join with. */
const CREDENTIAL_KEYS = new Set([
  'token',
  'password',
  'currentpassword',
  'newpassword',
  'confirmpassword',
  'refreshtoken',
  'accesstoken',
  'resettoken',
  'resettokenexpiry',
  'imappassword',
  'smtppassword',
  'apikey',
  'apitoken',
  'secret',
  'clientsecret',
]);

/** Keys that hold, or are built from, somebody's mail address. */
const EMAIL_KEYS = new Set([
  'email',
  'inviteeemail',
  'emailrecipients',
  'emailrecipientnames',
  'emailmessageid',
  'emailthreadid',
]);

/**
 * Remove credentials from a value kept in the activity log, at any depth.
 *
 * The log stores whole request and response bodies and is readable by every
 * member of an organization, so it is cleaned when an entry is written and again
 * when one is read. The second pass covers entries stored before the first
 * existed. With `emails`, mail addresses go too, for readers who are not meant to
 * have them.
 */
export function redactActivityValue<T>(value: T, options: { emails?: boolean } = {}): T {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactActivityValue(item, options)) as T;
  }
  if (value === null || typeof value !== 'object') return value;

  // Dates, decimals and the like serialize themselves; only plain objects have keys to check.
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;

  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const name = key.replace(/[_-]/g, '').toLowerCase();
    if (CREDENTIAL_KEYS.has(name) || (options.emails && EMAIL_KEYS.has(name))) continue;
    result[key] = redactActivityValue(item, options);
  }
  return result as T;
}
