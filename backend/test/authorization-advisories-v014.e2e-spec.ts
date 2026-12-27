import { randomUUID } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ProjectVisibility, Role, User } from '@prisma/client';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';
import { EventsGateway } from './../src/gateway/events.gateway';
import { PrismaService } from './../src/prisma/prisma.service';
import { JiraApiService } from './../src/modules/jira-sync/jira-api.service';
import { JiraSyncService } from './../src/modules/jira-sync/jira-sync.service';
import { SettingsService } from './../src/modules/settings/settings.service';
import { OidcService } from './../src/modules/auth/services/oidc.service';

/**
 * Regression tests for the advisories fixed after v0.1.3.
 *
 * The attacker owns an organization of their own, is an ordinary member of the
 * victim's organization and workspace, and has no part in the victim's private
 * project.
 */
describe('Authorization advisories fixed after v0.1.3 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  let owner: User;
  let attacker: User;
  let outsider: User;
  let admin: User;
  let victim: Tenant;
  let own: Tenant;

  interface Tenant {
    orgId: string;
    orgSlug: string;
    workspaceId: string;
    workspaceSlug: string;
    projectId: string;
    projectSlug: string;
    statusId: string;
    workflowId: string;
    taskId: string;
    title: string;
  }

  const uid = () => randomUUID().slice(0, 8);
  const makeUser = (name: string, role: Role = Role.MEMBER) =>
    prisma.user.create({
      data: {
        email: `${name}-${uid()}@example.com`,
        username: `${name}_${uid()}`,
        firstName: name,
        lastName: 'User',
        role,
        status: 'ACTIVE',
      },
    });

  async function makeTenant(ownerId: string, visibility: ProjectVisibility): Promise<Tenant> {
    const tag = uid();
    const org = await prisma.organization.create({
      data: { name: `Org ${tag}`, slug: `org-${tag}`, ownerId },
    });
    await prisma.organizationMember.create({
      data: { userId: ownerId, organizationId: org.id, role: Role.OWNER },
    });
    const workflow = await prisma.workflow.create({
      data: { name: 'Flow', organizationId: org.id, isDefault: true },
    });
    const status = await prisma.taskStatus.create({
      data: {
        name: 'To Do',
        color: '#111111',
        position: 1,
        workflowId: workflow.id,
        category: 'TODO',
      },
    });
    const workspace = await prisma.workspace.create({
      data: { name: `Ws ${tag}`, slug: `ws-${tag}`, organizationId: org.id },
    });
    await prisma.workspaceMember.create({
      data: { userId: ownerId, workspaceId: workspace.id, role: Role.OWNER },
    });
    const project = await prisma.project.create({
      data: {
        name: `Project ${tag}`,
        slug: `project-${tag}`,
        workspaceId: workspace.id,
        visibility,
        createdBy: ownerId,
        workflowId: workflow.id,
        color: '#000000',
      },
    });
    await prisma.projectMember.create({
      data: { userId: ownerId, projectId: project.id, role: Role.OWNER },
    });
    const title = `Secret${tag} plan`;
    const task = await prisma.task.create({
      data: {
        title,
        slug: `t-${tag}`,
        taskNumber: 1,
        projectId: project.id,
        statusId: status.id,
        createdBy: ownerId,
      },
    });
    return {
      orgId: org.id,
      orgSlug: org.slug,
      workspaceId: workspace.id,
      workspaceSlug: workspace.slug,
      projectId: project.id,
      projectSlug: project.slug,
      statusId: status.id,
      workflowId: workflow.id,
      taskId: task.id,
      title,
    };
  }

  const token = (user: User) => jwt.sign({ sub: user.id, email: user.email, role: user.role });
  type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
  const as = (user: User, method: Method, path: string) =>
    request(app.getHttpServer())
      [method](`/api${path}`)
      .set('Authorization', `Bearer ${token(user)}`);

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);

    owner = await makeUser('owner');
    attacker = await makeUser('attacker');
    outsider = await makeUser('outsider');
    admin = await makeUser('admin', Role.SUPER_ADMIN);
    victim = await makeTenant(owner.id, ProjectVisibility.PRIVATE);
    own = await makeTenant(attacker.id, ProjectVisibility.PRIVATE);
    await prisma.organizationMember.create({
      data: { userId: attacker.id, organizationId: victim.orgId, role: Role.MEMBER },
    });
    await prisma.workspaceMember.create({
      data: { userId: attacker.id, workspaceId: victim.workspaceId, role: Role.MEMBER },
    });
  }, 60_000);

  afterAll(async () => {
    await prisma.settings.deleteMany({
      where: { userId: null, key: { in: ['registration_enabled', 'sso_auto_register'] } },
    });
    await app.close();
  });

  describe('scoped roles', () => {
    it('does not let a membership row stand in for the platform administrator', async () => {
      const row = await prisma.organizationMember.findUniqueOrThrow({
        where: { userId_organizationId: { userId: attacker.id, organizationId: own.orgId } },
      });
      await prisma.organizationMember.update({
        where: { id: row.id },
        data: { role: Role.SUPER_ADMIN },
      });
      try {
        await as(attacker, 'get', `/admin/dashboard?organizationId=${own.orgId}`).expect(403);
        await as(attacker, 'get', `/admin/config?organizationId=${own.orgId}`).expect(403);
      } finally {
        await prisma.organizationMember.update({
          where: { id: row.id },
          data: { role: Role.OWNER },
        });
      }
    });

    it.each(['organization', 'workspace', 'project'])(
      'refuses to grant SUPER_ADMIN as a %s role',
      async (kind) => {
        const ids = {
          organization: { organizationId: own.orgId },
          workspace: { workspaceId: own.workspaceId },
          project: { projectId: own.projectId },
        }[kind];
        const path = `/${kind}-members`;
        const target = await makeUser('member');
        await prisma.organizationMember.create({
          data: { userId: target.id, organizationId: own.orgId, role: Role.MEMBER },
        });
        if (kind !== 'organization') {
          await as(attacker, 'post', path)
            .send({ userId: target.id, ...ids, role: 'SUPER_ADMIN' })
            .expect((res) => expect(res.status).toBeGreaterThanOrEqual(400));
          await as(attacker, 'post', path)
            .send({ userId: target.id, ...ids, role: 'MEMBER' })
            .expect(201);
        }
        const model = { organization: 'organizationMember', workspace: 'workspaceMember' }[kind];
        const table = (prisma as any)[model ?? 'projectMember'];
        const row = await table.findFirst({ where: { userId: target.id, ...ids } });
        await as(attacker, 'patch', `${path}/${row.id}`)
          .send({ role: 'SUPER_ADMIN' })
          .expect((res) => expect(res.status).toBeGreaterThanOrEqual(400));
        expect((await table.findUnique({ where: { id: row.id } })).role).toBe('MEMBER');
      },
    );

    it('refuses to move a membership into another organization or workspace', async () => {
      const orgRow = await prisma.organizationMember.findUniqueOrThrow({
        where: { userId_organizationId: { userId: attacker.id, organizationId: own.orgId } },
      });
      const other = await makeTenant(owner.id, ProjectVisibility.PRIVATE);
      await as(attacker, 'patch', `/organization-members/${orgRow.id}`).send({
        organizationId: other.orgId,
      });
      expect(
        (await prisma.organizationMember.findUniqueOrThrow({ where: { id: orgRow.id } }))
          .organizationId,
      ).toBe(own.orgId);

      const wsRow = await prisma.workspaceMember.findFirstOrThrow({
        where: { userId: attacker.id, workspaceId: own.workspaceId },
      });
      await as(attacker, 'patch', `/workspace-members/${wsRow.id}`).send({
        workspaceId: other.workspaceId,
      });
      expect(
        (await prisma.workspaceMember.findUniqueOrThrow({ where: { id: wsRow.id } })).workspaceId,
      ).toBe(own.workspaceId);
    });

    it.each(['jira', 'trello'])(
      'does not take a %s-sync scope from the query over the path',
      async (kind) => {
        await as(
          attacker,
          'delete',
          `/${kind}-sync/${victim.projectId}?projectId=${own.projectId}`,
        ).expect(403);
        await as(
          attacker,
          'get',
          `/workspaces/${victim.workspaceId}/${kind}-sync?organizationId=${own.orgId}`,
        ).expect(403);
      },
    );
  });

  describe('private projects', () => {
    it('are closed to ordinary members of the organization and workspace', async () => {
      await as(attacker, 'get', `/tasks/${victim.taskId}`).expect(403);
      await as(attacker, 'get', `/task-attachments/task/${victim.taskId}`).expect(403);
      await as(attacker, 'post', `/task-attachments/upload/${victim.taskId}`)
        .attach('file', Buffer.from('x'), 'x.txt')
        .expect(403);
    });

    it.each(['bulk-delete', 'bulk-status-update', 'bulk-assign'])(
      'are neither changed nor named by %s over all tasks',
      async (action) => {
        const res = await as(attacker, 'post', `/tasks/${action}`).send({
          all: true,
          projectId: victim.projectId,
          statusId: victim.statusId,
          assigneeIds: [attacker.id],
        });
        expect(res.text).not.toContain(victim.taskId);
        expect(res.text).not.toContain(victim.title);
        const task = await prisma.task.findUnique({
          where: { id: victim.taskId },
          include: { assignees: true },
        });
        expect(task?.assignees).toEqual([]);
      },
    );

    it('do not show up in search suggestions or a search across the organization', async () => {
      const word = victim.title.split(' ')[0];
      const mine = own.title.split(' ')[0];
      const get = async (user: User, q: string) =>
        (await as(user, 'get', `/search/suggestions?q=${q}&query=${q}`).expect(200)).text;
      expect(await get(attacker, word)).not.toContain(victim.title);
      expect(await get(outsider, word)).not.toContain(victim.title);
      expect(await get(attacker, mine)).toContain(own.title);

      const search = async (user: User) =>
        (
          await as(user, 'post', '/search/global')
            .send({ query: word, organizationId: victim.orgId, entityType: 'tasks' })
            .expect((res) => expect(res.status).toBeLessThan(300))
        ).text;
      expect(await search(attacker)).not.toContain(victim.title);
      expect(await search(owner)).toContain(victim.title);
    });

    it('stay out of the public charts', async () => {
      const get = (slug: string, rest: string) =>
        request(app.getHttpServer()).get(`/api/public/workspaces/${slug}/${rest}`);
      const open = await makeTenant(owner.id, ProjectVisibility.PUBLIC);
      for (const rest of ['charts?types=task-status&types=kpi-metrics', 'statuses']) {
        await get(victim.projectSlug, rest).expect(404);
        await get(open.projectSlug, rest).expect(200);
      }
    });
  });

  describe('task watchers', () => {
    beforeAll(async () => {
      await prisma.taskWatcher.create({ data: { taskId: victim.taskId, userId: owner.id } });
    });

    it('cannot be added, removed or listed by someone without access to the task', async () => {
      for (const action of ['', '/watch', '/toggle', '/unwatch']) {
        for (const userId of [attacker.id, owner.id]) {
          await as(attacker, 'post', `/task-watchers${action}`)
            .send({ taskId: victim.taskId, userId })
            // Leaving a task one does not watch is simply not found.
            .expect(action === '/unwatch' && userId === attacker.id ? 404 : 403);
        }
      }
      await as(attacker, 'get', `/task-watchers/task/${victim.taskId}`).expect(403);
      await as(attacker, 'get', `/task-watchers/check/${victim.taskId}/${owner.id}`).expect(403);
      await as(attacker, 'get', `/task-watchers/stats?taskId=${victim.taskId}`).expect(403);
      expect(await prisma.taskWatcher.count({ where: { taskId: victim.taskId } })).toBe(1);
    });

    it("do not reveal another user's watched tasks", async () => {
      const own = await as(attacker, 'get', `/task-watchers/user/${owner.id}/watched-tasks`);
      expect(own.status).toBe(403);
      const all = await as(attacker, 'get', '/task-watchers/stats');
      expect(all.text).not.toContain(victim.title);
    });

    it('still work for someone who can open the task', async () => {
      await as(owner, 'get', `/task-watchers/task/${victim.taskId}`).expect(200);
      await as(owner, 'post', '/task-watchers/toggle')
        .send({ taskId: victim.taskId, userId: owner.id })
        .expect((res) => expect(res.status).toBeLessThan(300));
    });
  });

  describe('live updates', () => {
    const join = async (user: User, event: 'joinProject' | 'joinTask' | 'joinOrganization') => {
      const rooms: string[] = [];
      const client = {
        userId: user.id,
        join: (room: string) => Promise.resolve(void rooms.push(room)),
        emit: () => true,
        rooms: new Set<string>(),
        leave: () => Promise.resolve(),
      };
      const data = {
        projectId: victim.projectId,
        taskId: victim.taskId,
        organizationId: victim.orgId,
      };
      const gateway = app.get(EventsGateway) as unknown as Record<
        string,
        (d: unknown, c: unknown) => Promise<void>
      >;
      await gateway[event](data, client);
      return rooms;
    };

    it('are only delivered to people who can open what they describe', async () => {
      expect(await join(attacker, 'joinProject')).toEqual([]);
      expect(await join(attacker, 'joinTask')).toEqual([]);
      expect(await join(outsider, 'joinOrganization')).toEqual([]);
      expect(await join(owner, 'joinProject')).toEqual([`project:${victim.projectId}`]);
      expect(await join(owner, 'joinTask')).toEqual([`task:${victim.taskId}`]);
    });
  });

  describe('organization member directory', () => {
    it('needs a slug and a membership', async () => {
      await as(outsider, 'get', '/organization-members/slug').expect(400);
      await as(outsider, 'get', `/organization-members/slug?slug=${victim.orgSlug}`).expect(403);
      await as(outsider, 'get', `/organization-members/slug?slug=missing-${uid()}`).expect(404);
      await as(attacker, 'get', `/organization-members/slug?slug=${victim.orgSlug}`).expect(200);
    });
  });

  describe('server-wide actions', () => {
    const mail = { to: 'someone@example.com', subject: 'Hi', template: 'welcome', data: {} };

    it('leave sending mail to the administrator', async () => {
      const call = (user: User, method: 'get' | 'post', path: string) =>
        request(app.getHttpServer())
          [method](path)
          .set('Authorization', `Bearer ${token(user)}`);
      await call(attacker, 'post', '/email/send').send(mail).expect(403);
      await call(attacker, 'post', '/email/send-bulk')
        .send({ recipients: [mail.to], subject: 'Hi', template: 'welcome', data: {} })
        .expect(403);
      await call(attacker, 'get', '/email/queue/stats').expect(403);
      await call(admin, 'get', '/email/queue/stats').expect((res) => {
        expect(res.status).not.toBe(403);
      });
    });

    it('no longer hand out presigned storage URLs', async () => {
      const instance = app.getHttpAdapter().getInstance();
      const stack = (instance.router ?? instance._router).stack;
      const paths = stack.map((l: any) => String(l.route?.path ?? ''));
      expect(paths.length).toBeGreaterThan(100);
      expect(paths.filter((p: string) => /presigned|\/s3/.test(p))).toEqual([]);
    });
  });

  describe('Jira import', () => {
    it("does not touch another project's task that carries the same issue id", async () => {
      const issueId = `issue-${uid()}`;
      await prisma.task.update({ where: { id: victim.taskId }, data: { jiraIssueId: issueId } });
      const sync = app.get(JiraSyncService);
      const api = app.get(JiraApiService);
      jest.spyOn(sync as any, 'decryptCredentials').mockReturnValue({ email: 'e', apiToken: 't' });
      jest.spyOn(api, 'getIssuesBatch').mockImplementation(async function* () {
        yield [
          {
            id: issueId,
            key: 'X-1',
            fields: {
              summary: 'Overwritten',
              status: { id: '1', name: 'To Do' },
              updated: new Date().toISOString(),
              created: new Date().toISOString(),
            },
          },
        ] as any;
      } as any);
      const row = await prisma.jiraSync.create({
        data: {
          projectId: own.projectId,
          jiraSiteUrl: 'https://example.atlassian.net',
          jiraProjectKey: 'X',
          jiraEmail: 'x',
          jiraApiToken: 'x',
        },
      });
      await sync.runSync(row, attacker.id);

      const task = await prisma.task.findUniqueOrThrow({ where: { id: victim.taskId } });
      expect(task.title).toBe(victim.title);
      expect(task.projectId).toBe(victim.projectId);
      expect(
        await prisma.task.count({ where: { projectId: own.projectId, jiraIssueId: issueId } }),
      ).toBe(1);
      jest.restoreAllMocks();
    });
  });

  describe('project inbox', () => {
    const settings = {
      emailAddress: `inbox-${uid()}@example.com`,
      imapUsername: 'u',
      imapPassword: 'p',
      smtpUsername: 'u',
      smtpPassword: 'p',
    };

    it.each([
      ['127.0.0.1', 993],
      ['169.254.169.254', 993],
      ['::ffff:10.0.0.1', 993],
      ['8.8.8.8', 6379],
    ])('will not connect to %s port %s', async (host, port) => {
      await prisma.projectInbox.upsert({
        where: { projectId: own.projectId },
        create: {
          projectId: own.projectId,
          name: 'Inbox',
          defaultStatusId: own.statusId,
        },
        update: {},
      });
      const res = await as(attacker, 'put', `/projects/${own.projectId}/inbox/email-account`).send({
        ...settings,
        imapHost: host,
        imapPort: port,
        smtpHost: '8.8.8.8',
        smtpPort: 587,
      });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('This mail server is not allowed');
    });
  });

  describe('accounts', () => {
    const post = (path: string, body: object) =>
      request(app.getHttpServer()).post(`/api/auth${path}`).send(body);

    it('slows down password guessing against one account', async () => {
      const email = `guess-${uid()}@example.com`;
      const statuses: number[] = [];
      for (let i = 0; i < 22; i++) {
        statuses.push((await post('/login', { email, password: 'wrong' })).status);
      }
      expect(statuses.slice(0, 20)).not.toContain(429);
      expect(statuses.slice(20)).toEqual([429, 429]);
      const other = await post('/login', { email: `x${email}`, password: 'wrong' });
      expect(other.status).not.toBe(429);
    });

    it('does not store a password reset token as it was sent', async () => {
      const sent: string[] = [];
      const user = await makeUser('reset');
      const { AuthService } = await import('./../src/modules/auth/auth.service');
      const auth = app.get(AuthService) as any;
      const email = auth.emailService;
      const spy = jest
        .spyOn(email, 'sendPasswordResetEmail')
        .mockImplementation((...args: any[]) =>
          Promise.resolve(void sent.push(JSON.stringify(args))),
        );
      await post('/forgot-password', { email: user.email });
      spy.mockRestore();
      const { resetToken } = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { resetToken: true },
      });
      expect(resetToken).toMatch(/^[0-9a-f]{64}$/);
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain(resetToken);
      const token = /[0-9a-f]{64}/.exec(sent[0])?.[0];
      await request(app.getHttpServer())
        .get(`/api/auth/verify-reset-token/${token}`)
        .expect((res) => expect(res.body.valid).toBe(true));
      await request(app.getHttpServer())
        .get(`/api/auth/verify-reset-token/${resetToken}`)
        .expect((res) => expect(res.body.valid).not.toBe(true));
    });

    it('does not promote whoever signs in when there is no administrator', async () => {
      const bcrypt = await import('bcrypt');
      const user = await makeUser('early');
      await prisma.user.update({
        where: { id: user.id },
        data: { password: await bcrypt.hash('Correct-horse-1', 4) },
      });
      const admins = await prisma.user.findMany({ where: { role: Role.SUPER_ADMIN } });
      const ids = { in: admins.map((a) => a.id) };
      await prisma.user.updateMany({ where: { id: ids }, data: { role: Role.MEMBER } });
      try {
        const res = await post('/login', { email: user.email, password: 'Correct-horse-1' });
        expect(res.status).toBeLessThan(300);
        const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
        expect(after.role).toBe(Role.MEMBER);
      } finally {
        await prisma.user.updateMany({ where: { id: ids }, data: { role: Role.SUPER_ADMIN } });
      }
    });
  });

  describe('SSO accounts', () => {
    const find = (email: string, unverified = false) =>
      (app.get(OidcService) as any).findOrCreateSsoUser(
        email,
        'Sso',
        'User',
        `sub-${uid()}`,
        'idp',
        !unverified,
        unverified,
      );
    const set = (key: string, value: string) => app.get(SettingsService).set(key, value);

    it('are created while public registration is off, when auto-create is on', async () => {
      await set('registration_enabled', 'false');
      await set('sso_auto_register', 'false');
      await expect(find(`sso-${uid()}@example.com`)).rejects.toThrow('currently disabled');
      await set('sso_auto_register', 'true');
      const email = `sso-${uid()}@example.com`;
      expect((await find(email)).email).toBe(email);
      await set('registration_enabled', 'true');
    });

    it('do not take over an existing account through an unverified address', async () => {
      await expect(find(owner.email, true)).rejects.toThrow('has not verified');
      const row = await prisma.user.findUniqueOrThrow({ where: { id: owner.id } });
      expect(row.externalId).toBeNull();
    });
  });

  it('sends a content security policy that blocks inline scripts', async () => {
    const res = await request(app.getHttpServer()).get('/api/health');
    const policy = res.headers['content-security-policy'];
    expect(policy).toMatch(/script-src 'self'/);
    expect(policy).toContain("object-src 'none'");
    expect(/script-src ([^;]*)/.exec(policy)?.[1]).not.toMatch(/unsafe|https:|\*/);
  });
});
