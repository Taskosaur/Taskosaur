import { EmailAccount } from '@prisma/client';
import * as SMTPTransport from 'nodemailer/lib/smtp-transport';
import { resolveMailTarget } from '../../../common/safe-mail-host';

type SecureVersion = 'TLSv1' | 'TLSv1.1' | 'TLSv1.2' | 'TLSv1.3';

/** SMTP settings for a project's own account, connecting to a checked address. */
export async function buildSmtpOptions(
  account: EmailAccount,
  password: string,
): Promise<SMTPTransport.Options> {
  const target = await resolveMailTarget(account.smtpHost, account.smtpPort || 587, 'smtp');
  const servername = account.smtpServername || target.servername;
  return {
    host: target.host,
    port: target.port,
    secure: target.port === 465,
    requireTLS: account.smtpRequireTls === true,
    auth: { user: account.smtpUsername!, pass: password },
    tls: {
      rejectUnauthorized: account.smtpTlsRejectUnauth !== false,
      minVersion: (account.smtpTlsMinVersion || 'TLSv1.2') as SecureVersion,
      ...(servername && { servername }),
    },
  };
}
