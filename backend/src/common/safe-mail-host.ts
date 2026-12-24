import * as dns from 'dns/promises';
import * as net from 'net';
import { BadRequestException, Logger } from '@nestjs/common';
import { hostnameAllowed, isPrivateIp, parseHostAllowlist } from './safe-outbound-http';

/**
 * The mail counterpart of safe-outbound-http. A project's managers choose which
 * IMAP and SMTP servers this process connects to, so the same rules apply: check
 * every address a name resolves to, then connect to the address that was checked
 * rather than to the name.
 */

const logger = new Logger('SafeMailHost');

const PORTS = {
  imap: [143, 993],
  smtp: [25, 465, 587, 2525],
} as const;

export type MailProtocol = keyof typeof PORTS;

export interface MailTarget {
  /** The address that was checked. Connect to this. */
  host: string;
  port: number;
  /** The name to verify the certificate against. Absent when the host is an address. */
  servername?: string;
}

const REFUSED = 'This mail server is not allowed';

function refuse(reason: string): never {
  // The caller is told only that it was refused. The reason would turn this into
  // a way of mapping the network the server sits in.
  logger.warn(`Refused mail server: ${reason}`);
  throw new BadRequestException(REFUSED);
}

const allowPrivate = () => process.env.MAIL_ALLOW_PRIVATE_HOSTS === 'true';

function checkShape(rawHost: string, port: number, protocol: MailProtocol): string {
  const host = rawHost.trim().toLowerCase().replace(/\.$/, '');
  if (!net.isIP(host) && !/^[a-z0-9_]([a-z0-9_.-]*[a-z0-9])?$/.test(host)) {
    return refuse(`malformed host ${JSON.stringify(rawHost)}`);
  }
  if (!hostnameAllowed(host, parseHostAllowlist(process.env.MAIL_ALLOWED_HOSTS, ['*']))) {
    return refuse(`${host} is not in MAIL_ALLOWED_HOSTS`);
  }
  // Private servers often sit on other ports, and an operator who allows them has
  // already accepted what this process can reach.
  const validPort = Number.isInteger(port) && port >= 1 && port <= 65535;
  if (!validPort || (!allowPrivate() && !(PORTS[protocol] as readonly number[]).includes(port))) {
    return refuse(`port ${port} is not a usual ${protocol} port`);
  }
  return host;
}

function checkAddresses(host: string, addresses: { address: string }[]): void {
  if (allowPrivate()) return;
  const bad = addresses.find(({ address }) => isPrivateIp(address));
  if (bad) refuse(`${host} resolves to non-public address ${bad.address}`);
}

/**
 * Check settings before they are saved. A name that does not resolve yet is let
 * through, because nothing connects until resolveMailTarget has checked it again.
 */
export async function assertMailHostAllowed(
  rawHost: string,
  port: number,
  protocol: MailProtocol,
): Promise<void> {
  const host = checkShape(rawHost, port, protocol);
  checkAddresses(host, await dns.lookup(host, { all: true }).catch(() => []));
}

/** Resolve and check a mail server immediately before connecting to it. */
export async function resolveMailTarget(
  rawHost: string | null | undefined,
  port: number,
  protocol: MailProtocol,
): Promise<MailTarget> {
  if (!rawHost) throw new BadRequestException('Mail server host is not configured');
  const host = checkShape(rawHost, port, protocol);
  const addresses = await dns.lookup(host, { all: true }).catch(() => []);
  if (addresses.length === 0) {
    throw new BadRequestException('Mail server host could not be resolved');
  }
  checkAddresses(host, addresses);
  return {
    host: addresses[0].address,
    port,
    ...(net.isIP(host) ? {} : { servername: host }),
  };
}

/**
 * What to tell the person testing their settings. The raw error can carry the
 * other server's banner or the exact socket failure, which describes whatever is
 * listening there. This says enough to correct the settings and no more.
 */
export function describeMailError(error: unknown): string {
  if (error instanceof BadRequestException) return error.message;
  const e = error as { code?: string; message?: string; authenticationFailed?: boolean };
  if (e?.authenticationFailed || e?.code === 'EAUTH') {
    return 'Signing in failed. Check the username and password.';
  }
  if (/certificate|self.signed|altname/i.test(e?.message ?? '')) {
    return 'The server certificate could not be verified.';
  }
  return 'Could not connect. Check the host, port and encryption settings.';
}
