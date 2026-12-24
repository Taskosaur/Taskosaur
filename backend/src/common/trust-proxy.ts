/**
 * Read TRUST_PROXY: a number of proxies, or a comma-separated list of proxy
 * addresses. "true" is refused, because it believes whatever address the client
 * sends and so switches the rate limits off.
 */
export function parseTrustProxy(raw: string | undefined): number | string[] | undefined {
  const value = raw?.trim();
  if (!value || value === '0' || value.toLowerCase() === 'false') return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  if (value.toLowerCase() === 'true') {
    throw new Error('TRUST_PROXY must be a number of proxies or their addresses, not "true"');
  }
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}
