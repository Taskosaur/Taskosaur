import { randomUUID } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ProjectVisibility, Role, User } from '@prisma/client';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { EmailReplyService } from './../src/modules/inbox/services/email-reply.service';

/** Only the connection to the mail server is replaced. */
describe('Sending a comment as email (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let owner: User;
  let member: User;
  let viewer: User;
  let stranger: User;
  let projectId: string;
  let taskId: string;
  let taskSlug: string;
  let otherTaskId: string;
  const sendMail = jest.fn().mockResolvedValue({ messageId: '<sent@example.com>' });

  const uid = () => randomUUID().slice(0, 8);
  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `${name}-${uid()}@example.com`,
        username: `${name}_${uid()}`,
        firstName: name,
        lastName: 'User',
        role: Role.MEMBER,
        status: 'ACTIVE',
      },
    });
  const makeComment = () =>
    prisma.taskComment.create({ data: { content: 'Reply', taskId, authorId: owner.id } });
  const send = (user: User, task: string, commentId: string) =>
    request(app.getHttpServer())
      .post(`/api/tasks/${task}/comments/${commentId}/send-email`)
      .set(
        'Authorization',
        `Bearer ${jwt.sign({ sub: user.id, email: user.email, role: user.role })}`,
      );

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    jest
      .spyOn(app.get(EmailReplyService) as any, 'createTransporter')
      .mockResolvedValue({ sendMail });

    [owner, member, viewer, stranger] = await Promise.all(
      ['owner', 'member', 'viewer', 'stranger'].map(makeUser),
    );
    const tag = uid();
    const org = await prisma.organization.create({
      data: { name: `Org ${tag}`, slug: `org-${tag}`, ownerId: owner.id },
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
    // PUBLIC, so that a stranger may read the task and only the right to send is missing.
    const project = await prisma.project.create({
      data: {
        name: `Project ${tag}`,
        slug: `project-${tag}`,
        workspaceId: workspace.id,
        visibility: ProjectVisibility.PUBLIC,
        createdBy: owner.id,
        workflowId: workflow.id,
        color: '#000000',
      },
    });
    projectId = project.id;
    for (const [user, role] of [
      [member, Role.MEMBER],
      [viewer, Role.VIEWER],
    ] as const) {
      await prisma.projectMember.create({ data: { userId: user.id, projectId, role } });
    }
    const inbox = await prisma.projectInbox.create({
      data: { projectId, name: 'Support', defaultStatusId: status.id },
    });
    await prisma.emailAccount.create({
      data: {
        projectInboxId: inbox.id,
        emailAddress: `support-${tag}@example.com`,
        displayName: 'Support',
      },
    });
    const message = await prisma.inboxMessage.create({
      data: {
        projectInboxId: inbox.id,
        messageId: `<${tag}@example.com>`,
        threadId: `<${tag}@example.com>`,
        subject: 'Help',
        fromEmail: 'client@example.com',
        toEmails: [],
        ccEmails: ['copy@example.com'],
        bccEmails: [],
        headers: {},
        emailDate: new Date(),
      },
    });
    const makeTask = (n: number, data: object) =>
      prisma.task.create({
        data: {
          title: `Task ${n}`,
          slug: `t-${tag}-${n}`,
          taskNumber: n,
          projectId,
          statusId: status.id,
          createdBy: owner.id,
          ...data,
        },
      });
    const task = await makeTask(1, { allowEmailReplies: true, inboxMessageId: message.id });
    taskId = task.id;
    taskSlug = task.slug;
    otherTaskId = (await makeTask(2, {})).id;
  });

  beforeEach(() => sendMail.mockClear());
  afterAll(() => app.close());

  it.each(['stranger', 'viewer'])('refuses a %s and sends nothing', async (who) => {
    const comment = await makeComment();
    const res = await send(who === 'viewer' ? viewer : stranger, taskId, comment.id);
    expect(res.status).toBe(403);
    expect(res.text).not.toContain('client@example.com');
    expect(sendMail).not.toHaveBeenCalled();
    const after = await prisma.taskComment.findUniqueOrThrow({ where: { id: comment.id } });
    expect(after.sentAsEmail).toBe(false);
  });

  it('refuses a comment of another task, even from someone who may edit both', async () => {
    const comment = await makeComment();
    await send(member, otherTaskId, comment.id).expect(404);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('refuses a stranger who names a task of their own', async () => {
    const comment = await makeComment();
    const task = await prisma.task.findUniqueOrThrow({ where: { id: otherTaskId } });
    const own = await prisma.task.create({
      data: {
        title: 'Own',
        slug: `own-${uid()}`,
        taskNumber: 3,
        projectId,
        statusId: task.statusId,
        assignees: { create: [{ userId: stranger.id }] },
      },
    });
    await send(stranger, own.id, comment.id).expect(404);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('lets a project member send, by task id or slug', async () => {
    for (const task of [taskId, taskSlug]) {
      const comment = await makeComment();
      const res = await send(member, task, comment.id).expect(201);
      expect(res.body.recipients).toEqual(['client@example.com', 'copy@example.com']);
    }
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it('keeps writing to the creator of a task that did not start from an email', async () => {
    const first = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    const task = await prisma.task.create({
      data: {
        title: 'Not from email',
        slug: `plain-${uid()}`,
        taskNumber: 4,
        projectId,
        statusId: first.statusId,
        createdBy: owner.id,
        allowEmailReplies: true,
        reporters: { create: [{ userId: owner.id }, { userId: member.id }] },
      },
    });
    for (let n = 0; n < 3; n++) {
      const comment = await prisma.taskComment.create({
        data: { content: `Update ${n}`, taskId: task.id, authorId: member.id },
      });
      const res = await send(member, task.id, comment.id).expect(201);
      expect(res.body.recipients[0]).toBe(owner.email);
      expect(sendMail.mock.calls[n][0].to).toBe(owner.email);
      const stored = await prisma.taskComment.findUniqueOrThrow({ where: { id: comment.id } });
      expect(stored.emailRecipients).toEqual(res.body.recipients);
      // Later mails copy the reporters, without naming the creator twice.
      if (n > 0) expect(sendMail.mock.calls[n][0].cc).toBe(member.email);
    }
  });
});
