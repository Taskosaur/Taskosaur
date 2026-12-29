import { randomUUID } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { EmailAccount, Role, User } from '@prisma/client';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { EmailSyncService } from './../src/modules/inbox/services/email-sync.service';

/**
 * Runs received messages through the step the mail sync hands them to. Only the
 * connection to the mail server is left out.
 */
describe('Automatic task creation from email (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let sync: EmailSyncService;
  let owner: User;
  let stranger: User;
  let projectId: string;
  let inboxId: string;
  let labelId: string;
  let foreignLabelId: string;
  let account: EmailAccount;
  let imapUid = 0;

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

  async function makeProject(ownerId: string) {
    const tag = uid();
    const org = await prisma.organization.create({
      data: { name: `Org ${tag}`, slug: `org-${tag}`, ownerId },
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
    const project = await prisma.project.create({
      data: {
        name: `Project ${tag}`,
        slug: `project-${tag}`,
        workspaceId: workspace.id,
        createdBy: ownerId,
        workflowId: workflow.id,
        color: '#000000',
      },
    });
    await prisma.projectMember.create({
      data: { userId: ownerId, projectId: project.id, role: Role.OWNER },
    });
    const label = await prisma.label.create({
      data: { name: 'Support', color: '#222222', projectId: project.id },
    });
    return { project, status, label };
  }

  const receive = async (overrides: Record<string, unknown> = {}) => {
    const messageId = `<${uid()}@example.com>`;
    const message = {
      messageId,
      imapUid: ++imapUid,
      threadId: messageId,
      subject: `Printer ${uid()}`,
      from: 'Casey Client <casey@example.com>',
      to: ['support@example.com'],
      cc: [],
      bcc: [],
      text: 'It is on fire',
      date: new Date(),
      headers: {},
      ...overrides,
    };
    await (
      sync as unknown as {
        createAndProcessMessage(m: typeof message, a: EmailAccount): Promise<void>;
      }
    ).createAndProcessMessage(message, account);
    const stored = await prisma.inboxMessage.findFirstOrThrow({ where: { messageId } });
    const task = await prisma.task.findFirst({
      where: { inboxMessageId: stored.id },
      include: { assignees: true, reporters: true, labels: true },
    });
    return { messageId, stored, task };
  };

  const setRule = async (actions: object) => {
    await prisma.inboxRule.deleteMany({ where: { projectInboxId: inboxId } });
    await prisma.inboxRule.create({
      data: {
        projectInboxId: inboxId,
        name: 'Printers',
        conditions: { subject: { contains: 'printer' } },
        actions: actions as any,
      },
    });
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    sync = app.get(EmailSyncService);
    jest.spyOn(sync, 'markMessageAsReadOnServer').mockResolvedValue(undefined);

    owner = await makeUser('owner');
    stranger = await makeUser('stranger');
    const own = await makeProject(owner.id);
    foreignLabelId = (await makeProject(stranger.id)).label.id;
    projectId = own.project.id;
    labelId = own.label.id;
    const inbox = await prisma.projectInbox.create({
      data: {
        projectId,
        name: 'Support',
        defaultStatusId: own.status.id,
        defaultAssigneeId: owner.id,
        autoCreateTask: true,
      },
    });
    inboxId = inbox.id;
    account = await prisma.emailAccount.create({
      data: {
        projectInboxId: inbox.id,
        emailAddress: `support-${uid()}@example.com`,
      } as any,
    });
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  it('makes a task reported by the sender and assigned to the default assignee', async () => {
    const { stored, task } = await receive();
    expect(task).not.toBeNull();
    expect(task!.projectId).toBe(projectId);
    expect(task!.assignees.map((a) => a.userId)).toEqual([owner.id]);
    const sender = await prisma.user.findUniqueOrThrow({ where: { email: 'casey@example.com' } });
    expect(task!.reporters.map((r) => r.userId)).toEqual([sender.id]);
    expect(stored.converted).toBe(true);
  });

  it('adds a reply to the task as a comment', async () => {
    const first = await receive();
    const reply = await receive({ threadId: first.messageId, inReplyTo: first.messageId });
    expect(reply.task).toBeNull();
    const comments = await prisma.taskComment.findMany({ where: { taskId: first.task!.id } });
    expect(comments.map((c) => c.emailMessageId)).toEqual([reply.messageId]);
  });

  it('applies the assignee and labels of a rule', async () => {
    await prisma.projectInbox.update({ where: { id: inboxId }, data: { defaultAssigneeId: null } });
    await setRule({ assignTo: owner.id, addLabels: [labelId, labelId], setPriority: 'HIGH' });
    const { task } = await receive();
    expect(task!.assignees.map((a) => a.userId)).toEqual([owner.id]);
    expect(task!.labels.map((l) => l.labelId)).toEqual([labelId]);
    expect(task!.priority).toBe('HIGH');
  });

  it('skips people and labels from outside the project but still makes the task', async () => {
    await setRule({ assignTo: stranger.id, addLabels: [foreignLabelId, labelId, 'not-an-id'] });
    const { task } = await receive();
    expect(task).not.toBeNull();
    expect(task!.assignees).toEqual([]);
    expect(task!.labels.map((l) => l.labelId)).toEqual([labelId]);
  });
});
