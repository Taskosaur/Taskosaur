import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import { join } from 'path';
import { CryptoService } from '../crypto.service';
import { RateLimitStore } from '../rate-limit.store';
import { assertProductionSecrets, PUBLISHED_ENCRYPTION_KEYS } from '../required-secrets';
import { describeMailError, resolveMailTarget } from '../safe-mail-host';
import { isPrivateIp } from '../safe-outbound-http';
import { inlineScriptHashes } from '../security-headers';
import { parseTrustProxy } from '../trust-proxy';

const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
});

describe('assertProductionSecrets', () => {
  const good = {
    NODE_ENV: 'production',
    JWT_SECRET: 'a'.repeat(40),
    JWT_REFRESH_SECRET: 'b'.repeat(40),
    ENCRYPTION_KEY: 'c'.repeat(40),
  };

  it('accepts generated secrets, and anything outside production', () => {
    expect(assertProductionSecrets(good)).toBe(good);
    expect(() => assertProductionSecrets({ NODE_ENV: 'development' })).not.toThrow();
  });

  it.each([
    ['ENCRYPTION_KEY', ''],
    ['ENCRYPTION_KEY', PUBLISHED_ENCRYPTION_KEYS[1]],
    ['JWT_SECRET', 'your-jwt-secret-key-change-this'],
    ['JWT_REFRESH_SECRET', undefined],
  ])('refuses %s=%s without repeating the value', (name, value) => {
    const run = () => assertProductionSecrets({ ...good, [name]: value });
    expect(run).toThrow(name);
    if (value) expect(run).not.toThrow(value);
  });
});

describe('CryptoService', () => {
  it('still reads values stored under a published key after the key is replaced', () => {
    process.env.ENCRYPTION_KEY = PUBLISHED_ENCRYPTION_KEYS[1];
    const old = new CryptoService().encrypt('stored before');
    process.env.ENCRYPTION_KEY = 'd'.repeat(64);
    const current = new CryptoService();
    expect(current.decrypt(old)).toBe('stored before');
    expect(current.decrypt(current.encrypt('stored after'))).toBe('stored after');
  });

  it('does not start in production without a key', () => {
    process.env.NODE_ENV = 'production';
    process.env.ENCRYPTION_KEY = '';
    expect(() => new CryptoService()).toThrow('ENCRYPTION_KEY');
  });
});

describe('parseTrustProxy', () => {
  it('reads a count or addresses, and refuses to trust everyone', () => {
    expect(parseTrustProxy(undefined)).toBeUndefined();
    expect(parseTrustProxy('0')).toBeUndefined();
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('10.0.0.1, loopback')).toEqual(['10.0.0.1', 'loopback']);
    expect(() => parseTrustProxy('true')).toThrow();
  });
});

describe('RateLimitStore', () => {
  it('counts within a window and starts again after it', () => {
    const store = new RateLimitStore();
    expect(store.hit('k', 1000, 0).count).toBe(1);
    expect(store.hit('k', 1000, 500).count).toBe(2);
    expect(store.hit('other', 1000, 500).count).toBe(1);
    expect(store.hit('k', 1000, 1001).count).toBe(1);
  });
});

describe('isPrivateIp', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::a00:1',
    '2002:7f00:1::',
  ])('refuses %s', (ip) => expect(isPrivateIp(ip)).toBe(true));

  it.each(['8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('allows %s', (ip) =>
    expect(isPrivateIp(ip)).toBe(false),
  );
});

describe('resolveMailTarget', () => {
  it('lets an operator open the local network', async () => {
    await expect(resolveMailTarget('127.0.0.1', 993, 'imap')).rejects.toThrow('not allowed');
    process.env.MAIL_ALLOW_PRIVATE_HOSTS = 'true';
    await expect(resolveMailTarget('127.0.0.1', 1143, 'imap')).resolves.toEqual({
      host: '127.0.0.1',
      port: 1143,
    });
    process.env.MAIL_ALLOWED_HOSTS = 'imap.example.com';
    await expect(resolveMailTarget('127.0.0.1', 1143, 'imap')).rejects.toThrow('not allowed');
  });

  it('does not repeat what the other server said', () => {
    const error = new Error('connect ECONNREFUSED 10.0.0.5:6379 -ERR unknown command');
    expect(describeMailError(error)).not.toMatch(/10\.0\.0\.5|ERR/);
  });
});

describe('inlineScriptHashes', () => {
  it('covers the inline scripts that run, and nothing else', () => {
    const dir = fs.mkdtempSync(join(os.tmpdir(), 'csp-'));
    fs.mkdirSync(join(dir, 'login'));
    const page =
      '<script src="/a.js"></script><script>theme()</script>' +
      '<script id="__NEXT_DATA__" type="application/json">{}</script>';
    fs.writeFileSync(join(dir, 'index.html'), page);
    fs.writeFileSync(join(dir, 'login', 'index.html'), page);
    const hash = createHash('sha256').update('theme()').digest('base64');
    expect(inlineScriptHashes(dir)).toEqual([`'sha256-${hash}'`]);
    expect(inlineScriptHashes(join(dir, 'missing'))).toEqual([]);
    fs.rmSync(dir, { recursive: true });
  });
});
