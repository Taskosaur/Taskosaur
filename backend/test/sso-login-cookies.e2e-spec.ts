import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';
import { OidcService } from './../src/modules/auth/services/oidc.service';

describe('SSO login cookies (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    jest.spyOn(app.get(OidcService), 'getAuthorizationUrl').mockResolvedValue({
      url: 'https://provider.example.com/auth',
      state: 'state-value',
      nonce: 'nonce-value',
    });
  });

  afterAll(() => app.close());

  it('are sent when the provider returns the browser from another site', async () => {
    const res = await request(app.getHttpServer()).get('/api/auth/oidc/login').expect(302);
    const cookies = res.headers['set-cookie'] as unknown as string[];
    for (const name of ['oidc_state', 'oidc_nonce']) {
      const cookie = cookies.find((value) => value.startsWith(`${name}=`));
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(cookie).toMatch(/HttpOnly/i);
    }
  });
});
