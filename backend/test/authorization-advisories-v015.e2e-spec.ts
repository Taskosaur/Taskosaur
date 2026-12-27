import { randomUUID } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ProjectVisibility, Role, User } from '@prisma/client';
import * as request from 'supertest';
import * as bcrypt from 'bcrypt';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { redactActivityValue } from './../src/common/redact-activity.util';
import { hashRefreshToken } from './../src/modules/auth/refresh-token.util';

/**
 * Regression tests for the advisories fixed after v0.1.4.
 *
 * The attacker owns an organization of their own, is an ordinary member of the
 * victim's organization and workspace, and has no part in the victim's private
 * project.
 */
describe('Authorization advisories fixed after v0.1.4 (e2e)', () => {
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
    await app.close();
  });

  const anonymous = (path: string) => request(app.getHttpServer()).get(`/api${path}`);
  const comment = (user: User, taskId: string, content: string) =>
    as(user, 'post', '/task-comments').send({ taskId, content });

  describe('credentials', () => {
    const SECRETS = ['password', 'refreshToken', 'resetToken', 'imapPassword', 'smtpPassword'];
    const expectNoSecrets = (body: unknown) => {
      const text = JSON.stringify(body);
      for (const key of SECRETS) expect(text).not.toContain(`"${key}"`);
    };

    beforeAll(async () => {
      await prisma.user.update({
        where: { id: owner.id },
        data: { password: 'hash', refreshToken: 'digest', resetToken: uid() },
      });
    });

    it('leaves them out of any query that does not ask', async () => {
      const row = await prisma.organizationMember.findFirstOrThrow({
        where: { userId: owner.id },
        include: { user: true },
      });
      expect(row.user.email).toBe(owner.email);
      expectNoSecrets(row);
    });

    it('does not return them from the user list or a user', async () => {
      expectNoSecrets((await as(admin, 'get', '/users').expect(200)).body);
      expectNoSecrets((await as(owner, 'get', `/users/${owner.id}`).expect(200)).body);
    });

    it('does not return them, or mail passwords, from an inbox', async () => {
      await prisma.projectMember.create({
        data: { userId: owner.id, projectId: own.projectId, role: Role.MEMBER },
      });
      const path = `/projects/${own.projectId}/inbox`;
      const created = await as(attacker, 'post', path)
        .send({ name: 'Inbox', defaultStatusId: own.statusId, defaultAssigneeId: owner.id })
        .expect(201);
      expectNoSecrets(created.body);
      await prisma.emailAccount.create({
        data: {
          projectInboxId: created.body.id,
          emailAddress: `${uid()}@example.com`,
          imapPassword: 'x',
          smtpPassword: 'x',
        },
      });
      const updated = await as(attacker, 'put', path)
        .send({ name: 'Renamed', defaultAssigneeId: owner.id })
        .expect(200);
      expect(updated.body.defaultAssignee.id).toBe(owner.id);
      expect(updated.body.emailAccount).toBeTruthy();
      expectNoSecrets(updated.body);

      const message = await prisma.inboxMessage.create({
        data: {
          projectInboxId: created.body.id,
          messageId: uid(),
          threadId: uid(),
          subject: 'Hello',
          fromEmail: 'someone@example.com',
          headers: {},
          emailDate: new Date(),
        } as any,
      });
      const task = await as(attacker, 'post', `${path}/messages/${message.id}/convert`).expect(201);
      expect(task.body.assignees[0].user.id).toBe(owner.id);
      expectNoSecrets(task.body);
    });

    it('refuses a default assignee from outside the project', async () => {
      const path = `/projects/${own.projectId}/inbox`;
      await as(attacker, 'put', path).send({ defaultAssigneeId: admin.id }).expect(400);
      const inbox = await prisma.projectInbox.findUniqueOrThrow({
        where: { projectId: own.projectId },
      });
      expect(inbox.defaultAssigneeId).toBe(owner.id);
    });

    it('does not assign a stranger an older inbox still names', async () => {
      const inbox = await prisma.projectInbox.update({
        where: { projectId: own.projectId },
        data: { defaultAssigneeId: admin.id },
      });
      const message = await prisma.inboxMessage.create({
        data: {
          projectInboxId: inbox.id,
          messageId: uid(),
          threadId: uid(),
          subject: 'Hello again',
          fromEmail: 'someone@example.com',
          headers: {},
          emailDate: new Date(),
        } as any,
      });
      const path = `/projects/${own.projectId}/inbox/messages/${message.id}/convert`;
      expect((await as(attacker, 'post', path).expect(201)).body.assignees).toEqual([]);
    });

    it('does not attach a message to a task of another project by its thread', async () => {
      const threadId = uid();
      await prisma.task.update({
        where: { id: victim.taskId },
        data: { emailThreadId: threadId },
      });
      const inbox = await prisma.projectInbox.findUniqueOrThrow({
        where: { projectId: own.projectId },
      });
      const message = await prisma.inboxMessage.create({
        data: {
          projectInboxId: inbox.id,
          messageId: uid(),
          threadId,
          subject: 'Forged thread',
          fromEmail: 'someone@example.com',
          headers: {},
          emailDate: new Date(),
        } as any,
      });
      const path = `/projects/${own.projectId}/inbox/messages/${message.id}/convert`;
      const res = await as(attacker, 'post', path).expect(201);
      expect(res.body.projectId).toBe(own.projectId);
      expect(res.text).not.toContain(victim.title);
    });

    it('stores refresh tokens as a digest and accepts only the token itself', async () => {
      const password = 'Correct-horse-1';
      const user = await makeUser('session');
      await prisma.user.update({
        where: { id: user.id },
        data: { password: await bcrypt.hash(password, 4) },
      });
      const login = await request(app.getHttpServer())
        .post('/api/auth/login')
        .send({ email: user.email, password })
        .expect(200);
      const refreshToken = login.body.refresh_token as string;
      const stored = () =>
        prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { refreshToken: true } });
      expect((await stored()).refreshToken).toBe(hashRefreshToken(refreshToken));

      const refresh = (token: string) =>
        request(app.getHttpServer()).post('/api/auth/refresh').send({ refresh_token: token });
      await refresh((await stored()).refreshToken as string).expect(401);
      const renewed = await refresh(refreshToken).expect(200);

      // A row from before tokens were hashed holds the token itself.
      const next = renewed.body.refresh_token as string;
      await prisma.user.update({ where: { id: user.id }, data: { refreshToken: next } });
      await refresh(next).expect(401);
    });
  });

  describe('private project comments', () => {
    let bystander: User;
    beforeAll(async () => {
      // In the organization, and in no workspace or project.
      bystander = await makeUser('bystander');
      await prisma.organizationMember.create({
        data: { userId: bystander.id, organizationId: victim.orgId, role: Role.VIEWER },
      });
    });

    it('are closed to organization and workspace members outside the project', async () => {
      const made = await comment(owner, victim.taskId, 'Hidden words').expect(201);
      const { slug } = await prisma.task.findUniqueOrThrow({ where: { id: victim.taskId } });
      for (const user of [attacker, bystander, outsider]) {
        for (const task of [victim.taskId, slug]) {
          await as(user, 'get', `/task-comments?taskId=${task}`).expect(403);
          await comment(user, task, 'Let me in').expect(403);
        }
        for (const path of [
          `/task-comments/${made.body.id}`,
          `/task-comments/${made.body.id}/replies`,
          `/task-comments/task/${victim.taskId}/tree`,
        ]) {
          expect((await as(user, 'get', path)).status).toBe(403);
        }
        await as(user, 'post', `/tasks/${victim.taskId}/comments`)
          .send({ comment: 'Side door' })
          .expect(403);
        await as(user, 'delete', `/task-comments/${made.body.id}`).expect(403);
      }
      expect(await prisma.taskComment.count({ where: { taskId: victim.taskId } })).toBe(1);
    });

    it('stay open to the people who work on the task', async () => {
      const member = await makeUser('worker');
      await prisma.organizationMember.create({
        data: { userId: member.id, organizationId: victim.orgId, role: Role.MEMBER },
      });
      await prisma.projectMember.create({
        data: { userId: member.id, projectId: victim.projectId, role: Role.MEMBER },
      });
      const made = await comment(member, victim.taskId, 'On it').expect(201);
      const list = await as(member, 'get', `/task-comments?taskId=${victim.taskId}`).expect(200);
      expect(list.text).toContain('On it');
      await as(owner, 'delete', `/task-comments/${made.body.id}`).expect((res) =>
        expect(res.status).toBeLessThan(300),
      );
    });
  });

  describe('share links', () => {
    it('cannot be made, listed or revoked from outside a private project', async () => {
      const body = { taskId: victim.taskId, expiresInDays: 7 };
      const share = await as(owner, 'post', '/task-shares').send(body).expect(201);
      for (const user of [attacker, outsider]) {
        await as(user, 'post', '/task-shares').send(body).expect(403);
        await as(user, 'get', `/task-shares/task/${victim.taskId}`).expect(403);
        await as(user, 'delete', `/task-shares/${share.body.id}`).expect(403);
      }
      const list = await as(owner, 'get', `/task-shares/task/${victim.taskId}`).expect(200);
      expect(list.body.map((item: any) => item.id)).toEqual([share.body.id]);
      await anonymous(`/public/tasks/${share.body.token}`).expect(200);
      await as(owner, 'delete', `/task-shares/${share.body.id}`).expect(200);
      await anonymous(`/public/tasks/${share.body.token}`).expect(404);
    });
  });

  describe('labels of a private project', () => {
    it('are closed to workspace members outside it, on both controllers', async () => {
      const label = (
        await as(owner, 'post', '/labels')
          .send({ name: `Hidden${uid()}`, color: '#111111', projectId: victim.projectId })
          .expect(201)
      ).body;
      const pair = { taskId: victim.taskId, labelId: label.id };
      const many = { taskId: victim.taskId, labelIds: [label.id] };

      await as(attacker, 'get', `/labels?projectId=${victim.projectId}`).expect(403);
      expect((await as(attacker, 'get', '/labels').expect(200)).text).not.toContain(label.name);
      await as(attacker, 'get', `/labels/${label.id}`).expect(403);
      await as(attacker, 'patch', `/labels/${label.id}`).send({ name: 'Mine' }).expect(403);
      await as(attacker, 'delete', `/labels/${label.id}`).expect(403);
      await as(attacker, 'post', '/labels/assign').send(pair).expect(403);
      await as(attacker, 'post', '/labels/assign-multiple').send(many).expect(403);
      await as(attacker, 'get', `/labels/task/${victim.taskId}`).expect(403);
      await as(attacker, 'post', '/task-labels').send(pair).expect(403);
      await as(attacker, 'post', '/task-labels/assign-multiple').send(many).expect(403);

      await as(owner, 'post', '/task-labels').send(pair).expect(201);
      const all = await as(attacker, 'get', '/task-labels');
      expect(all.text).not.toContain(label.name);
      const single = `${victim.taskId}/${label.id}`;
      await as(attacker, 'delete', `/task-labels/${single}`).expect(403);
      await as(attacker, 'delete', `/labels/task/${victim.taskId}/label/${label.id}`).expect(403);
      expect((await as(owner, 'get', `/labels/task/${victim.taskId}`)).text).toContain(label.name);
      await as(owner, 'delete', `/task-labels/${single}`).expect(200);
    });
  });

  describe('activity feeds', () => {
    const entry = (data: Record<string, unknown>) =>
      prisma.activityLog.create({
        data: {
          type: 'TASK_COMMENTED',
          description: 'Entry',
          entityType: 'Task',
          entityId: victim.taskId,
          userId: owner.id,
          organizationId: victim.orgId,
          ...data,
        } as any,
      });
    const orgFeed = (user: User) =>
      as(user, 'get', `/activity-logs/organization/${victim.orgId}/recent?limit=50`).expect(200);

    it('hide private projects from members who cannot open them', async () => {
      const open = await prisma.project.create({
        data: {
          name: 'Open',
          slug: `open-${uid()}`,
          workspaceId: victim.workspaceId,
          visibility: ProjectVisibility.INTERNAL,
          createdBy: owner.id,
          workflowId: victim.workflowId,
          color: '#000000',
        },
      });
      const hidden = [
        await entry({ newValue: { content: 'Hidden words' } }),
        await entry({ entityType: 'Project', entityId: victim.projectId }),
        await entry({ entityType: 'Task', entityId: randomUUID() }),
        await entry({
          entityType: 'Task Comment',
          entityId: randomUUID(),
          newValue: { taskId: victim.taskId },
        }),
        await entry({
          entityType: 'Invitation',
          entityId: victim.orgId,
          newValue: { projectId: victim.projectId },
        }),
      ];
      const shown = [
        await entry({ entityType: 'Project', entityId: open.id }),
        await entry({ entityType: 'Organization', entityId: victim.orgId }),
      ];
      const ids = (res: request.Response) => res.body.activities.map((item: any) => item.id);

      const seen = ids(await orgFeed(attacker));
      for (const item of shown) expect(seen).toContain(item.id);
      for (const item of hidden) expect(seen).not.toContain(item.id);
      const ownerSees = ids(await orgFeed(owner));
      for (const item of [...shown, ...hidden]) expect(ownerSees).toContain(item.id);

      const wsPath = `/workspaces/recent/${victim.workspaceId}?limit=50`;
      const inWorkspace = await as(attacker, 'get', wsPath).expect(200);
      expect(ids(inWorkspace)).toContain(shown[0].id);
      expect(ids(inWorkspace)).not.toContain(hidden[0].id);
      expect(inWorkspace.body.pagination.totalCount).toBe(ids(inWorkspace).length);
      expect(ids(await as(owner, 'get', wsPath).expect(200))).toContain(hidden[0].id);

      const stats = await as(attacker, 'get', `/organizations/${victim.orgId}/stats`).expect(200);
      const recent = stats.body.recentActivities.map((item: any) => item.id);
      for (const item of hidden) expect(recent).not.toContain(item.id);
    });

    it('never show an invitation token, including in entries already stored', async () => {
      const email = `newboss-${uid()}@example.com`;
      const res = await as(owner, 'post', '/invitations')
        .set('X-Organization-ID', victim.orgId)
        .send({ inviteeEmail: email, organizationId: victim.orgId, role: 'OWNER' })
        .expect(201);
      expect(res.body).not.toHaveProperty('token');
      const { token: secret } = await prisma.invitation.findFirstOrThrow({
        where: { inviteeEmail: email },
      });
      await entry({
        type: 'INVITATION_SENT',
        entityType: 'Invitation',
        entityId: victim.orgId,
        newValue: { token: secret, inviteeEmail: email, role: 'OWNER' },
      });

      const viewer = await orgFeed(attacker);
      expect(viewer.text).toContain('INVITATION_SENT');
      expect(viewer.text).not.toContain(secret);
      expect(viewer.text).not.toContain(email);
      const manager = await orgFeed(owner);
      expect(manager.text).not.toContain(secret);
      expect(manager.text).toContain(email);
    });

    it('redacts at any depth and leaves the rest alone', () => {
      const at = new Date();
      expect(
        redactActivityValue({ a: [{ refresh_token: 'x', ok: 1 }], email: 'e', at, none: null }),
      ).toEqual({ a: [{ ok: 1 }], email: 'e', at, none: null });
      expect(redactActivityValue({ user: { email: 'e', id: 1 } }, { emails: true })).toEqual({
        user: { id: 1 },
      });
    });
  });

  describe('invitations', () => {
    it('are not handed to an account registered on the invited address afterwards', async () => {
      const email = `invited-${uid()}@example.com`;
      await as(owner, 'post', '/invitations')
        .send({ inviteeEmail: email, organizationId: victim.orgId, role: 'OWNER' })
        .expect(201);
      const { token: secret } = await prisma.invitation.findFirstOrThrow({
        where: { inviteeEmail: email },
      });
      const late = await prisma.user.create({
        data: { email, username: uid(), firstName: 'Late', lastName: 'User' },
      });
      expect((await as(late, 'get', '/invitations/user').expect(200)).body).toEqual([]);
      // The link in the email is the proof, and still works.
      await as(late, 'patch', `/invitations/${secret}/accept`).expect(200);
    });

    it('are listed for an account that already existed', async () => {
      const user = await makeUser('existing');
      await as(owner, 'post', '/invitations')
        .send({ inviteeEmail: user.email, organizationId: victim.orgId, role: 'MEMBER' })
        .expect(201);
      const list = await as(user, 'get', '/invitations/user').expect(200);
      expect(list.body).toHaveLength(1);
      await as(user, 'patch', `/invitations/${list.body[0].token}/accept`).expect(200);
    });
  });

  describe('public task pages', () => {
    it('show no mail address to visitors', async () => {
      const open = await makeTenant(owner.id, ProjectVisibility.PUBLIC);
      await prisma.taskAssignee.create({ data: { taskId: open.taskId, userId: owner.id } });
      await prisma.taskReporter.create({ data: { taskId: open.taskId, userId: owner.id } });
      await prisma.task.update({
        where: { id: open.taskId },
        data: { emailThreadId: 'thread@example.com' },
      });
      const parent = await prisma.taskComment.create({
        data: {
          taskId: open.taskId,
          authorId: owner.id,
          content: 'Visible words',
          emailRecipients: ['customer@example.com'],
          emailRecipientNames: 'Customer <customer@example.com>',
          emailMessageId: `${uid()}@example.com`,
        },
      });
      await prisma.taskComment.create({
        data: {
          taskId: open.taskId,
          authorId: owner.id,
          parentCommentId: parent.id,
          content: 'Reply',
          emailRecipients: ['customer@example.com'],
        },
      });
      await prisma.activityLog.create({
        data: {
          type: 'TASK_ASSIGNED',
          description: 'Assigned',
          entityType: 'Task',
          entityId: open.taskId,
          userId: owner.id,
          newValue: { assignees: [{ id: owner.id, email: owner.email }] },
        },
      });
      const base = '/public/project-tasks';
      for (const path of ['', '/comments', '/activities', '/attachments']) {
        const res = await anonymous(`${base}${path}/${open.taskId}`).expect(200);
        expect(res.text).not.toContain('@example.com');
      }
      const comments = await anonymous(`${base}/comments/${open.taskId}`);
      expect(comments.text).toContain('Visible words');
      expect(comments.body[0].author.firstName).toBe('owner');
    });
  });
});
