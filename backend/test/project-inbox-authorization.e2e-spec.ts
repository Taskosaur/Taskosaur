import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, HttpStatus } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { Role, ProjectStatus, ProjectPriority, ProjectVisibility } from '@prisma/client';

/**
 * Every route under /api/projects/:projectId/inbox was reachable by any
 * authenticated user.
 *
 * The controller carried JwtAuthGuard alone, which authenticates without
 * authorizing, and no handler checked the caller against the project in the
 * path. A user who belonged to no part of the project could read its inbound
 * email, overwrite the IMAP and SMTP accounts it syncs from, and convert the
 * victim's messages into tasks in their project. The same user was refused by
 * that project's tasks, sprints, labels and comments, which is what makes this
 * a missing check rather than public data.
 *
 * Two separate things are needed and both are tested here. Project membership,
 * now required by RolesGuard from the class, with MANAGER for the routes that
 * change what the inbox connects to. And, because several handlers take a
 * message, rule or account id that is independent of the path, confirmation
 * that the id belongs to the project being addressed: otherwise a member of
 * their own project could pair their projectId with someone else's messageId.
 */
describe('Project inbox requires membership of that project (e2e)', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  const stamp = `${Date.now()}`;
  const rnd = () => Math.random().toString(36).slice(2, 8);
  const createdUserIds: string[] = [];

  const VICTIM_SUBJECT = `Wire transfer details for customer ${stamp}`;
  const VICTIM_BODY = 'Please use account 12345678 for the refund.';
  const VICTIM_IMAP_HOST = 'imap.victim-corp.example';

  let victimToken: string;
  let victimMemberToken: string;
  let attackerToken: string;
  let victimProjectId: string;
  let attackerProjectId: string;
  let victimMessageId: string;
  let victimRuleId: string;
  let victimAccountId: string;

  const mkUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `inbx-${label}-${stamp}-${rnd()}@example.com`,
        password: 'x',
        firstName: 'Inbx',
        lastName: label,
        role: Role.MEMBER,
      },
    });
    createdUserIds.push(user.id);
    return user;
  };

  // An organization with a project that has a working inbox, one message and
  // one rule, owned by a fresh account that is its only project member.
  const mkTenant = async (label: string, imapHost: string) => {
    const owner = await mkUser(label);
    const org = await prisma.organization.create({
      data: {
        name: `Inbx ${label} ${stamp}`,
        slug: `inbx-${label}-${stamp}-${rnd()}`,
        ownerId: owner.id,
      },
    });
    await prisma.organizationMember.create({
      data: { userId: owner.id, organizationId: org.id, role: Role.OWNER },
    });
    const workflow = await prisma.workflow.create({
      data: { name: `Inbx Flow ${label} ${stamp}`, organizationId: org.id, isDefault: true },
    });
    const status = await prisma.taskStatus.create({
      data: {
        name: 'To Do',
        color: '#ff0000',
        position: 1,
        workflowId: workflow.id,
        category: 'TODO',
      },
    });
    const workspace = await prisma.workspace.create({
      data: {
        name: `Inbx Ws ${label} ${stamp}`,
        slug: `inbx-ws-${label}-${stamp}-${rnd()}`,
        organizationId: org.id,
      },
    });
    const project = await prisma.project.create({
      data: {
        name: `Inbx Project ${label}`,
        slug: `inbx-proj-${label}-${stamp}-${rnd()}`,
        workspaceId: workspace.id,
        status: ProjectStatus.PLANNING,
        priority: ProjectPriority.MEDIUM,
        visibility: ProjectVisibility.PRIVATE,
        createdBy: owner.id,
        workflowId: workflow.id,
        color: '#000000',
      },
    });
    await prisma.projectMember.create({
      data: { userId: owner.id, projectId: project.id, role: Role.OWNER },
    });

    const inbox = await prisma.projectInbox.create({
      data: {
        projectId: project.id,
        name: `${label} support inbox`,
        emailAddress: `support-${label}-${stamp}-${rnd()}@example.com`,
        defaultStatusId: status.id,
      },
    });
    const account = await prisma.emailAccount.create({
      data: {
        projectInboxId: inbox.id,
        emailAddress: `acct-${label}-${stamp}-${rnd()}@example.com`,
        imapHost,
        imapUsername: 'real-user',
        imapPassword: 'ciphertext',
        smtpHost: imapHost,
        smtpUsername: 'real-user',
        smtpPassword: 'ciphertext',
      },
    });
    const message = await prisma.inboxMessage.create({
      data: {
        projectInboxId: inbox.id,
        messageId: `<msg-${label}-${stamp}-${rnd()}@example.com>`,
        threadId: `thread-${label}-${stamp}-${rnd()}`,
        subject: label === 'victim' ? VICTIM_SUBJECT : `${label} subject`,
        fromEmail: 'cfo@customer.example',
        bodyText: VICTIM_BODY,
        headers: {},
        emailDate: new Date(),
      },
    });
    const rule = await prisma.inboxRule.create({
      data: {
        projectInboxId: inbox.id,
        name: `${label} rule`,
        conditions: {},
        actions: {},
      },
    });

    return { owner, org, project, inbox, account, message, rule };
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
  });

  beforeEach(async () => {
    const victim = await mkTenant('victim', VICTIM_IMAP_HOST);
    const attacker = await mkTenant('attacker', 'imap.attacker.example');

    // A plain MEMBER of the victim project, to show the floor for changing
    // what the inbox connects to is higher than mere membership.
    const plainMember = await mkUser('plainmember');
    await prisma.organizationMember.create({
      data: { userId: plainMember.id, organizationId: victim.org.id, role: Role.MEMBER },
    });
    await prisma.projectMember.create({
      data: { userId: plainMember.id, projectId: victim.project.id, role: Role.MEMBER },
    });

    const token = (u: { id: string; email: string }) =>
      jwt.sign({ sub: u.id, email: u.email, role: Role.MEMBER });
    victimToken = token(victim.owner);
    attackerToken = token(attacker.owner);
    victimMemberToken = token(plainMember);

    victimProjectId = victim.project.id;
    attackerProjectId = attacker.project.id;
    victimMessageId = victim.message.id;
    victimRuleId = victim.rule.id;
    victimAccountId = victim.account.id;
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { ownerId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await app.close();
  });

  const base = () => `/api/projects/${victimProjectId}/inbox`;

  describe('a user who is not in the victim project', () => {
    it('cannot read the inbox configuration', async () => {
      const res = await request(app.getHttpServer())
        .get(base())
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(JSON.stringify(res.body)).not.toContain(VICTIM_IMAP_HOST);
    });

    it('cannot read the inbound messages', async () => {
      const res = await request(app.getHttpServer())
        .get(`${base()}/messages`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(JSON.stringify(res.body)).not.toContain(VICTIM_SUBJECT);
    });

    it('cannot read a single message', async () => {
      const res = await request(app.getHttpServer())
        .get(`${base()}/messages/${victimMessageId}`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(JSON.stringify(res.body)).not.toContain(VICTIM_SUBJECT);
    });

    it('cannot repoint the IMAP and SMTP account at a host it controls', async () => {
      const res = await request(app.getHttpServer())
        .put(`${base()}/email-account`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({
          emailAddress: `hijack-${stamp}@example.com`,
          imapHost: 'attacker.invalid',
          imapUsername: 'x',
          imapPassword: 'y',
          smtpHost: 'attacker.invalid',
          smtpUsername: 'x',
          smtpPassword: 'y',
        });

      expect(res.status).toBe(HttpStatus.FORBIDDEN);

      const account = await prisma.emailAccount.findUnique({ where: { id: victimAccountId } });
      expect(account?.imapHost).toBe(VICTIM_IMAP_HOST);
      expect(account?.smtpHost).toBe(VICTIM_IMAP_HOST);
    });

    it('cannot convert a victim message into a task', async () => {
      const res = await request(app.getHttpServer())
        .post(`${base()}/messages/${victimMessageId}/convert`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(await prisma.task.count({ where: { title: VICTIM_SUBJECT } })).toBe(0);
    });

    it('cannot ignore a victim message', async () => {
      const res = await request(app.getHttpServer())
        .post(`${base()}/messages/${victimMessageId}/ignore`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);

      const message = await prisma.inboxMessage.findUnique({ where: { id: victimMessageId } });
      expect(message?.status).toBe('PENDING');
    });

    it('cannot read or delete the inbox rules', async () => {
      await request(app.getHttpServer())
        .get(`${base()}/rules`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);

      await request(app.getHttpServer())
        .delete(`${base()}/rules/${victimRuleId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);

      expect(await prisma.inboxRule.count({ where: { id: victimRuleId } })).toBe(1);
    });
  });

  describe('a user addressing their own project with someone else’s ids', () => {
    // Membership alone would let this through, because the project in the path
    // really is theirs. The id has to be checked against it as well.
    const own = () => `/api/projects/${attackerProjectId}/inbox`;

    it('cannot read a foreign message through its own project', async () => {
      const res = await request(app.getHttpServer())
        .get(`${own()}/messages/${victimMessageId}`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.NOT_FOUND);
      expect(JSON.stringify(res.body)).not.toContain(VICTIM_SUBJECT);
    });

    it('cannot convert a foreign message through its own project', async () => {
      const res = await request(app.getHttpServer())
        .post(`${own()}/messages/${victimMessageId}/convert`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.NOT_FOUND);
      expect(await prisma.task.count({ where: { title: VICTIM_SUBJECT } })).toBe(0);
    });

    it('cannot ignore a foreign message through its own project', async () => {
      await request(app.getHttpServer())
        .post(`${own()}/messages/${victimMessageId}/ignore`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.NOT_FOUND);

      const message = await prisma.inboxMessage.findUnique({ where: { id: victimMessageId } });
      expect(message?.status).toBe('PENDING');
    });

    it('cannot delete a foreign rule through its own project', async () => {
      await request(app.getHttpServer())
        .delete(`${own()}/rules/${victimRuleId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.NOT_FOUND);

      expect(await prisma.inboxRule.count({ where: { id: victimRuleId } })).toBe(1);
    });

    it('cannot test a foreign email account through its own project', async () => {
      await request(app.getHttpServer())
        .post(`${own()}/test-email/${victimAccountId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.NOT_FOUND);
    });
  });

  describe('a plain member of the victim project', () => {
    it('can read the inbox and its messages', async () => {
      await request(app.getHttpServer())
        .get(base())
        .set('Authorization', `Bearer ${victimMemberToken}`)
        .expect(HttpStatus.OK);

      const res = await request(app.getHttpServer())
        .get(`${base()}/messages`)
        .set('Authorization', `Bearer ${victimMemberToken}`)
        .expect(HttpStatus.OK);

      expect(JSON.stringify(res.body)).toContain(VICTIM_SUBJECT);
    });

    it('cannot change what the inbox connects to', async () => {
      const res = await request(app.getHttpServer())
        .put(`${base()}/email-account`)
        .set('Authorization', `Bearer ${victimMemberToken}`)
        .send({
          emailAddress: `member-${stamp}@example.com`,
          imapHost: 'member.invalid',
          imapUsername: 'x',
          imapPassword: 'y',
          smtpHost: 'member.invalid',
          smtpUsername: 'x',
          smtpPassword: 'y',
        });

      expect(res.status).toBe(HttpStatus.FORBIDDEN);

      const account = await prisma.emailAccount.findUnique({ where: { id: victimAccountId } });
      expect(account?.imapHost).toBe(VICTIM_IMAP_HOST);
    });
  });

  describe('the project owner, who should be unaffected', () => {
    it('reads the inbox, and it carries no stored credentials', async () => {
      const res = await request(app.getHttpServer())
        .get(base())
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      expect(res.body.emailAccount?.imapHost).toBe(VICTIM_IMAP_HOST);
      // Ciphertext, but the sample env ships an example ENCRYPTION_KEY and the
      // code falls back to a development default, so it should not travel.
      expect(res.body.emailAccount?.imapPassword).toBeUndefined();
      expect(res.body.emailAccount?.smtpPassword).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain('ciphertext');
    });

    it('reads its own message by id and its rules', async () => {
      const res = await request(app.getHttpServer())
        .get(`${base()}/messages/${victimMessageId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);
      expect(res.body.subject).toBe(VICTIM_SUBJECT);

      await request(app.getHttpServer())
        .get(`${base()}/rules`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);
    });

    it('can still change the email account', async () => {
      await request(app.getHttpServer())
        .put(`${base()}/email-account`)
        .set('Authorization', `Bearer ${victimToken}`)
        .send({
          emailAddress: `owner-${stamp}-${rnd()}@example.com`,
          imapHost: 'imap.new-host.example',
          imapUsername: 'u',
          imapPassword: 'p',
          smtpHost: 'smtp.new-host.example',
          smtpUsername: 'u',
          smtpPassword: 'p',
        })
        .expect(HttpStatus.OK);

      const account = await prisma.emailAccount.findFirst({
        where: { projectInbox: { projectId: victimProjectId } },
      });
      expect(account?.imapHost).toBe('imap.new-host.example');
    });
  });
});
