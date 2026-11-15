import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, HttpStatus } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { SettingsService } from './../src/modules/settings/settings.service';
import { JwtService } from '@nestjs/jwt';
import { Role } from '@prisma/client';

/**
 * GET /api/settings handed instance secrets to any authenticated user.
 *
 * The controller carries JwtAuthGuard and nothing else, and the service
 * decrypted whatever it found, global rows included. Those globals are written
 * by the SUPER_ADMIN config page and include smtp_pass and sso_client_secret.
 * The admin API masks them on read; this user-facing path returned them in
 * plaintext, so any member could take the mail relay password and the OIDC
 * client secret, both of which are credentials to authorities outside
 * Taskosaur.
 *
 * The fix is at the HTTP boundary, not in the service: the mail sender and the
 * OIDC client read these same settings in process and need the real values. So
 * the reads behind the API withhold global encrypted values while the trusted
 * in-process read still decrypts them, and the last test here holds that line.
 */
describe('Settings endpoints do not disclose instance secrets (e2e)', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let prisma: PrismaService;
  let settings: SettingsService;
  let jwt: JwtService;

  const stamp = `${Date.now()}`;
  const rnd = () => Math.random().toString(36).slice(2, 8);
  const createdUserIds: string[] = [];
  const touchedKeys: string[] = [];

  const SMTP_PASSWORD = `smtp-secret-${stamp}-${rnd()}`;
  const SSO_SECRET = `sso-secret-${stamp}-${rnd()}`;
  const MASK = '••••••••';

  let memberToken: string;
  let memberId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    settings = app.get(SettingsService);
    jwt = app.get(JwtService);
  });

  beforeEach(async () => {
    const member = await prisma.user.create({
      data: {
        email: `set-member-${stamp}-${rnd()}@example.com`,
        password: 'x',
        firstName: 'Set',
        lastName: 'Member',
        role: Role.MEMBER,
      },
    });
    createdUserIds.push(member.id);
    memberId = member.id;
    memberToken = jwt.sign({ sub: member.id, email: member.email, role: Role.MEMBER });

    // What the SUPER_ADMIN config page writes: global, encrypted.
    await settings.set('smtp_pass', SMTP_PASSWORD, undefined, 'SMTP password', 'smtp', true);
    await settings.set(
      'sso_client_secret',
      SSO_SECRET,
      undefined,
      'SSO client secret',
      'sso',
      true,
    );
    // A global value that is not a secret, to show the endpoint still works.
    await settings.set('smtp_host', 'smtp.example.com', undefined, 'SMTP host', 'smtp', false);
    touchedKeys.push('smtp_pass', 'sso_client_secret', 'smtp_host');
  });

  afterAll(async () => {
    await prisma.settings.deleteMany({ where: { key: { in: touchedKeys } } });
    await prisma.settings.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await app.close();
  });

  describe('an ordinary member', () => {
    it('does not get the SMTP password from the category listing', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/settings?category=smtp')
        .set('Authorization', `Bearer ${memberToken}`)
        .expect(HttpStatus.OK);

      expect(JSON.stringify(res.body)).not.toContain(SMTP_PASSWORD);

      const row = (res.body as { key: string; value: string }[]).find((s) => s.key === 'smtp_pass');
      expect(row?.value).toBe(MASK);
    });

    it('does not get the SSO client secret from the category listing', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/settings?category=sso')
        .set('Authorization', `Bearer ${memberToken}`)
        .expect(HttpStatus.OK);

      expect(JSON.stringify(res.body)).not.toContain(SSO_SECRET);
    });

    it('does not get either secret from the unfiltered listing', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/settings')
        .set('Authorization', `Bearer ${memberToken}`)
        .expect(HttpStatus.OK);

      const body = JSON.stringify(res.body);
      expect(body).not.toContain(SMTP_PASSWORD);
      expect(body).not.toContain(SSO_SECRET);
    });

    it.each([
      ['smtp_pass', () => SMTP_PASSWORD],
      ['sso_client_secret', () => SSO_SECRET],
    ])('does not get %s by key', async (key, secret) => {
      const res = await request(app.getHttpServer())
        .get(`/api/settings/${key}`)
        .set('Authorization', `Bearer ${memberToken}`)
        .expect(HttpStatus.OK);

      expect(res.body.value).not.toBe(secret());
      expect(JSON.stringify(res.body)).not.toContain(secret());
      expect(res.body.value).toBe(MASK);
    });

    it('still reads a global setting that is not a secret', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/settings/smtp_host')
        .set('Authorization', `Bearer ${memberToken}`)
        .expect(HttpStatus.OK);

      expect(res.body.value).toBe('smtp.example.com');
    });

    it('still reads back its own setting, encrypted ones included', async () => {
      await request(app.getHttpServer())
        .post('/api/settings')
        .set('Authorization', `Bearer ${memberToken}`)
        .send({
          key: 'ai_api_key',
          value: 'my-own-key-value',
          category: 'ai',
          isEncrypted: true,
        })
        .expect(HttpStatus.CREATED);

      const res = await request(app.getHttpServer())
        .get('/api/settings/ai_api_key')
        .set('Authorization', `Bearer ${memberToken}`)
        .expect(HttpStatus.OK);

      // The caller's own value is theirs to read.
      expect(res.body.value).toBe('my-own-key-value');
    });

    it('cannot overwrite a secret by echoing the mask back', async () => {
      await request(app.getHttpServer())
        .post('/api/settings')
        .set('Authorization', `Bearer ${memberToken}`)
        .send({ key: 'smtp_pass', value: MASK, category: 'smtp', isEncrypted: true })
        .expect(HttpStatus.CREATED);

      // No user-specific row of dots was created, and the global secret is
      // untouched, so the mask cannot be laundered into a stored value.
      const userRow = await prisma.settings.findFirst({
        where: { userId: memberId, key: 'smtp_pass' },
      });
      expect(userRow).toBeNull();
      expect(await settings.get('smtp_pass')).toBe(SMTP_PASSWORD);
    });
  });

  describe('the trusted in-process read, which the mail sender depends on', () => {
    it('still returns the real secrets', async () => {
      // If this ever fails, outgoing mail and SSO are broken, which is the
      // thing a careless version of this fix would do.
      expect(await settings.get('smtp_pass')).toBe(SMTP_PASSWORD);
      expect(await settings.get('sso_client_secret')).toBe(SSO_SECRET);
    });
  });
});
