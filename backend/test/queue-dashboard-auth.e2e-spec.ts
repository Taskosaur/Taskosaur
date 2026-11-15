import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';

/**
 * The Bull Board dashboard at /api/queues used to be served to anyone when its
 * credentials were unset.
 *
 * queue-ui.controller.ts is @Public(), so JwtAuthGuard never sees it, and its
 * own Basic-auth block ran only `if (this.bullBoardEmail &&
 * this.bullBoardPassword)`. Neither docker-compose.prod.yml nor
 * docker-compose.yml passes those variables and neither sets env_file, so both
 * defaulted to '' and the dashboard answered unauthenticated requests.
 *
 * What that exposes is not just queue metadata. The password-reset mail is
 * queued with the plaintext reset token in its payload, and the queue keeps the
 * last ten completed jobs (`removeOnComplete: 10` in queue.module.ts), so
 * reading the board was enough to take over an account.
 *
 * The dashboard now refuses to serve anything until both credentials are set,
 * and checks them when they are. Unset is off, not open.
 */
describe('Queue dashboard authentication (e2e)', () => {
  jest.setTimeout(60000);

  const EMAIL_KEY = 'BULL_BOARD_EMAIL';
  const PASSWORD_KEY = 'BULL_BOARD_PASSWORD';
  const savedEmail = process.env[EMAIL_KEY];
  const savedPassword = process.env[PASSWORD_KEY];

  // ConfigModule reads .env through dotenv, which does not overwrite a key
  // already present in process.env, so setting these here decides what the
  // controller sees.
  const bootWith = async (email: string, password: string) => {
    process.env[EMAIL_KEY] = email;
    process.env[PASSWORD_KEY] = password;
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = moduleFixture.createNestApplication();
    await app.init();
    return app;
  };

  const restoreEnv = () => {
    if (savedEmail === undefined) delete process.env[EMAIL_KEY];
    else process.env[EMAIL_KEY] = savedEmail;
    if (savedPassword === undefined) delete process.env[PASSWORD_KEY];
    else process.env[PASSWORD_KEY] = savedPassword;
  };

  // Paths the reporter reached unauthenticated: the dashboard page, the API the
  // page calls for the queue list and job payloads, and the reachability probe.
  const readPaths = ['/api/queues', '/api/queues/', '/api/queues/api/queues', '/api/queues/test'];

  describe('with no credentials configured', () => {
    let app: INestApplication;

    beforeAll(async () => {
      app = await bootWith('', '');
    });

    afterAll(async () => {
      await app?.close();
      restoreEnv();
    });

    // The status alone does not prove refusal. The Bull Board router hands a
    // path it does not recognise to Express, whose own 404 body reads
    // "Cannot GET ...", so an unauthenticated request that reached the board
    // can also answer 404. Requiring the gate's own body is what distinguishes
    // "turned away before the board" from "reached the board, which had
    // nothing to say"; without it this spec passes against the vulnerable code.
    const expectRefused = (res: request.Response) => {
      expect(res.status).toBe(404);
      expect(res.text).toBe('Not found');
      expect(res.text).not.toMatch(/Cannot (GET|POST|PUT)/);
      expect(res.text).not.toMatch(/bull|dashboard/i);
    };

    it.each(readPaths)('does not serve %s', async (path) => {
      expectRefused(await request(app.getHttpServer()).get(path));
    });

    it('does not accept job submission either', async () => {
      expectRefused(
        await request(app.getHttpServer())
          .post('/api/queues/api/queues/email/add')
          .send({ name: 'send-email', data: {} }),
      );
    });

    it('does not accept queue control', async () => {
      expectRefused(await request(app.getHttpServer()).put('/api/queues/api/queues/email/pause'));
    });

    it('does not offer to authenticate, so there is nothing to guess at', async () => {
      const res = await request(app.getHttpServer()).get('/api/queues/');
      expect(res.headers['www-authenticate']).toBeUndefined();
    });
  });

  describe('with credentials configured', () => {
    let app: INestApplication;
    const email = 'queue-admin@example.com';
    const password = 'a-long-dashboard-password';
    const creds = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

    beforeAll(async () => {
      app = await bootWith(email, password);
    });

    afterAll(async () => {
      await app?.close();
      restoreEnv();
    });

    it.each(readPaths)('challenges an unauthenticated request to %s', async (path) => {
      const res = await request(app.getHttpServer()).get(path);

      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toMatch(/Basic/);
    });

    it('rejects a wrong password', async () => {
      await request(app.getHttpServer())
        .get('/api/queues/')
        .set('Authorization', creds(email, 'not-the-password'))
        .expect(401);
    });

    it('rejects a wrong username', async () => {
      await request(app.getHttpServer())
        .get('/api/queues/')
        .set('Authorization', creds('someone-else@example.com', password))
        .expect(401);
    });

    it('rejects a malformed Authorization header', async () => {
      for (const header of ['Bearer sometoken', 'Basic', 'Basic !!!not-base64', '']) {
        const res = await request(app.getHttpServer())
          .get('/api/queues/')
          .set('Authorization', header);
        expect(res.status).toBe(401);
      }
    });

    it('lets the configured credentials through', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/queues/test')
        .set('Authorization', creds(email, password));

      // The point is that the credential gate opened. Asserting "not 401" keeps
      // this independent of whether a Redis-backed queue is up in this
      // environment, which decides what the board itself then renders.
      expect(res.status).not.toBe(401);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'ok' });
    });
  });
});
