import * as dns from 'dns/promises';
import type { LookupAddress } from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';

/**
 * Shared protections for outbound requests whose destination comes from
 * configuration rather than from this codebase.
 *
 * Anywhere an operator or a user supplies a URL that the server then fetches,
 * the server can be aimed at things only it can reach: cloud metadata, an
 * internal admin port, a database's HTTP interface. The checks here exist to
 * stop that, and they have to work together, because each one alone is
 * bypassable:
 *
 *   - Parsing rules refuse shapes that hide a destination (credentials in the
 *     URL, a path or query that redirects meaning).
 *   - Every address the hostname resolves to is checked, not just the first,
 *     so a name that returns one public and one private address is refused.
 *   - The connection is pinned to the address that was checked, so a name that
 *     resolves differently a moment later (DNS rebinding) cannot move it.
 *   - Redirects are refused by the caller, because a redirect is a fresh
 *     destination that none of the above has seen.
 *
 * The Jira integration used these rules first; they live here so the AI
 * provider endpoint is held to the same standard rather than a weaker copy.
 */

/** Parse a comma-separated allowlist env var into lowercase patterns. */
export function parseHostAllowlist(raw: string | undefined, fallback: string[]): string[] {
  const entries = (raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return entries.length ? entries : fallback;
}

/**
 * Match a hostname against an allowlist. `*` allows everything; `*.example.com`
 * matches exactly one label, the same way a wildcard certificate does, so it
 * cannot be widened by an extra dot.
 */
export function hostnameAllowed(hostname: string, allowlist: string[]): boolean {
  const host = hostname.toLowerCase();
  for (const pattern of allowlist) {
    if (pattern === '*') return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // ".example.com"
      if (host.endsWith(suffix) && host.indexOf('.') === host.length - suffix.length) {
        return true;
      }
    } else if (pattern === host) {
      return true;
    }
  }
  return false;
}

/**
 * Is this address one that only the server can reach? Covers loopback, the
 * private ranges, link-local (including cloud metadata at 169.254.169.254),
 * carrier-grade NAT, the documentation ranges, and multicast. An address this
 * does not recognise as a public unicast address is treated as private, so a
 * parsing surprise fails closed.
 */
export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const groups = expandIpv6(ip);
    const embeddedV4 = (high: number, low: number) =>
      isPrivateIp([high >> 8, high & 0xff, low >> 8, low & 0xff].join('.'));

    // Forms that carry an IPv4 address are judged by the address they carry:
    // mapped (::ffff:0:0/96), NAT64 (64:ff9b::/96) and 6to4 (2002::/16).
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      return embeddedV4(groups[6], groups[7]);
    }
    if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
      return embeddedV4(groups[6], groups[7]);
    }
    if (groups[0] === 0x2002) return embeddedV4(groups[1], groups[2]);

    // Everything routable on the public internet is inside 2000::/3, apart from
    // the documentation and Teredo ranges.
    if ((groups[0] & 0xe000) !== 0x2000) return true;
    return groups[0] === 0x2001 && (groups[1] === 0xdb8 || groups[1] === 0);
  }
  return true;
}

/** The eight 16-bit groups of a valid IPv6 address, however it was abbreviated. */
function expandIpv6(ip: string): number[] {
  let address = ip.toLowerCase().split('%')[0];
  const dotted = address.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    address = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = address.split('::');
  const parse = (part?: string) => (part ? part.split(':').map((g) => parseInt(g, 16)) : []);
  const left = parse(head);
  const right = parse(tail);
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

export interface SafeDestinationOptions {
  /** Hostname patterns that may be reached at all. */
  allowlist: string[];
  /**
   * Permit http:// and addresses only the server can reach. Off by default.
   * A deployment that genuinely fetches from its own network (a self-hosted
   * model server, say) turns this on knowingly, and it is the operator's
   * decision rather than something a request can ask for.
   */
  allowPrivate?: boolean;
  /** Require the URL to be a bare origin with no path. */
  originOnly?: boolean;
}

export interface SafeDestination {
  /** The origin as written, for logging and for messages people read. */
  origin: string;
  /** The validated URL, including its path when originOnly is off. */
  url: string;
  hostname: string;
  /**
   * The origin to actually send to. The host here is the literal address that
   * was checked, not the name: connecting to an address cannot be re-pointed by
   * a later DNS answer, because no lookup happens at connect time. The name
   * still governs TLS through `servername` on the agent, and still reaches the
   * server in `hostHeader`, so certificate checking and virtual hosting behave
   * exactly as they would for a request written the ordinary way.
   */
  requestOrigin: string;
  /** requestOrigin with the validated path, query and fragment kept. */
  requestUrl: string;
  /** The value for the Host header: the name, plus the port when it is not the default. */
  hostHeader: string;
  /** An agent bound to this destination's TLS name. Do not share it between hosts. */
  agent: http.Agent | https.Agent;
}

/** Raised when a destination is refused. Callers map it to a 400. */
export class UnsafeDestinationError extends Error {}

/**
 * Validate a caller-supplied URL and return an agent pinned to the address that
 * was actually checked.
 *
 * Refusal messages stay vague on purpose. A precise reason ("resolved to
 * 10.0.0.5") turns this into a scanner for the internal network, so the caller
 * learns only that the destination was refused; the specific reason is logged
 * for the operator instead.
 */
export async function resolveSafeDestination(
  rawUrl: string,
  opts: SafeDestinationOptions,
  onReject?: (reason: string) => void,
): Promise<SafeDestination> {
  const reject = (reason: string): never => {
    onReject?.(reason);
    throw new UnsafeDestinationError('Invalid or unsupported URL');
  };

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UnsafeDestinationError('Invalid URL format');
  }

  const isHttps = parsed.protocol === 'https:';
  const isHttp = parsed.protocol === 'http:';
  if (!isHttps && !(isHttp && opts.allowPrivate)) {
    return reject(`protocol ${parsed.protocol} not permitted`);
  }

  // Credentials in a URL are a way to make one destination look like another.
  if (parsed.username || parsed.password) {
    return reject('URL must not include credentials');
  }

  if (opts.originOnly) {
    if (parsed.search || parsed.hash) {
      return reject('URL must not include query parameters or a fragment');
    }
    if (parsed.pathname && parsed.pathname !== '/') {
      return reject('URL must be an origin with no path');
    }
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostnameAllowed(hostname, opts.allowlist)) {
    return reject(`hostname ${hostname} is not in the allowlist`);
  }

  let addresses: LookupAddress[];
  try {
    addresses = await dns.lookup(hostname, { all: true });
  } catch {
    throw new UnsafeDestinationError(`Cannot resolve hostname: ${hostname}`);
  }
  if (!addresses.length) {
    throw new UnsafeDestinationError(`Cannot resolve hostname: ${hostname}`);
  }

  // Every address, not just the one that will be used: a name resolving to both
  // a public and a private address must not be usable to reach the private one.
  if (!opts.allowPrivate) {
    for (const { address } of addresses) {
      if (isPrivateIp(address)) {
        return reject(`${hostname} resolved to non-public address ${address}`);
      }
    }
  }

  const { address: pinnedIp, family: pinnedFamily } = addresses[0];
  if (!pinnedIp || typeof pinnedFamily !== 'number' || pinnedFamily === 0) {
    throw new UnsafeDestinationError('Cannot resolve hostname: invalid DNS response');
  }

  // Send to the address that was checked, rather than sending to the name and
  // hoping it still resolves the same way. A hostname in the URL is resolved
  // again when the socket opens, which is the gap DNS rebinding lives in; an
  // address is not resolved at all, so the gap is not there to exploit.
  //
  // Everything the name was doing is kept: `servername` drives SNI and, with
  // it, certificate verification, so a certificate that does not cover the name
  // still fails. The Host header carries the name for virtual hosting, which
  // matters because most providers share an address across many names.
  //
  // The agent belongs to this destination because `servername` is fixed on it.
  // Sharing one between hosts would offer a pooled connection with the wrong
  // TLS name attached, and servers answer that with 421.
  const literalHost = net.isIPv6(pinnedIp) ? `[${pinnedIp}]` : pinnedIp;

  // Read the port as a number and range-check it rather than pasting the text
  // back into a URL. `new URL` accepts some things that are not a port once
  // they are concatenated somewhere else, and a number cannot carry any of it.
  const defaultPort = isHttps ? 443 : 80;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return reject(`port ${parsed.port} is not a valid port`);
  }

  const agent = isHttps
    ? new https.Agent({ servername: hostname, keepAlive: false })
    : new http.Agent({ keepAlive: false });

  // Every part of the destination prefix is now something this function chose:
  // the scheme is one of two literals picked by a boolean, the host is the
  // address that was checked, and the port is a bounded integer. None of it is
  // the caller's text pasted back in.
  const scheme = isHttps ? 'https:' : 'http:';
  const origin = `${parsed.protocol}//${parsed.host}`;
  const requestOrigin = `${scheme}//${literalHost}:${port}`;
  const requestUrl = opts.originOnly
    ? requestOrigin
    : `${requestOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;

  return {
    origin,
    url: opts.originOnly ? origin : parsed.toString(),
    hostname,
    requestOrigin,
    requestUrl,
    hostHeader: parsed.host,
    agent,
  };
}
