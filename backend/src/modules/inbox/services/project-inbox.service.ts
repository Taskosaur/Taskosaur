import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { assertMailHostAllowed } from '../../../common/safe-mail-host';
import { CryptoService } from '../../../common/crypto.service';
import {
  CreateInboxDto,
  UpdateInboxDto,
  SetupEmailDto,
  MessageFiltersDto,
  CreateRuleDto,
} from '../dto';
import { MessageStatus, Prisma } from '@prisma/client';

/** What a response may say about the person an inbox assigns tasks to. */
const ASSIGNEE_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
} as const;

/**
 * What a response may say about the connected mail account.
 *
 * imapPassword and smtpPassword are deliberately absent. They are AES-256-GCM
 * ciphertext rather than plaintext, but nothing in the UI needs the value and an
 * installation with a known ENCRYPTION_KEY would let a reader decrypt them.
 */
const EMAIL_ACCOUNT_SELECT = {
  id: true,
  emailAddress: true,
  displayName: true,
  syncEnabled: true,
  lastSyncAt: true,
  lastSyncError: true,
  imapHost: true,
  imapPort: true,
  imapUseSsl: true,
  imapServername: true,
  smtpHost: true,
  smtpPort: true,
  smtpServername: true,
  smtpRequireTls: true,
  smtpUsername: true,
  imapUsername: true,
} as const;

@Injectable()
export class ProjectInboxService {
  constructor(
    private prisma: PrismaService,
    private crypto: CryptoService,
  ) {}

  /**
   * Tasks made from this inbox may only be assigned to somebody who already works
   * in the project or its workspace. Any other user id is a stranger's.
   */
  private async isAssignable(projectId: string, userId: string): Promise<boolean> {
    const project = await this.prisma.project.findFirst({
      where: {
        id: projectId,
        OR: [
          { members: { some: { userId } } },
          { workspace: { members: { some: { userId } } } },
          { workspace: { organization: { ownerId: userId } } },
        ],
      },
      select: { id: true },
    });
    return project !== null;
  }

  /** The first of these people who may be assigned a task of the project. */
  async firstAssignable(
    projectId: string,
    userIds: (string | null | undefined)[],
  ): Promise<string | null> {
    for (const userId of userIds) {
      if (userId && (await this.isAssignable(projectId, userId))) return userId;
    }
    return null;
  }

  private async assertAssignable(projectId: string, userId?: string | null): Promise<void> {
    if (userId && !(await this.isAssignable(projectId, userId))) {
      throw new BadRequestException('The default assignee must be a member of this project');
    }
  }

  async createInbox(projectId: string, data: CreateInboxDto) {
    // Check if project exists
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
    });
    if (!project) {
      throw new NotFoundException('Project not found');
    }

    // Check if inbox already exists for this project
    const existingInbox = await this.prisma.projectInbox.findUnique({
      where: { projectId },
    });
    if (existingInbox) {
      return existingInbox;
    }

    // Check if email address is already in use by another project
    if (data.emailAddress) {
      const existingEmailInbox = await this.prisma.projectInbox.findUnique({
        where: { emailAddress: data.emailAddress },
      });
      if (existingEmailInbox) {
        throw new BadRequestException(
          `Email address ${data.emailAddress} is already in use by another project inbox`,
        );
      }
    }

    await this.assertAssignable(projectId, data.defaultAssigneeId);

    const synncInterval = data.syncInterval ? parseInt(data.syncInterval, 10) : 5;
    return this.prisma.projectInbox.create({
      data: {
        projectId,
        name: data.name,
        description: data.description,
        emailAddress: data.emailAddress,
        emailSignature: data.emailSignature,
        autoReplyEnabled: data.autoReplyEnabled ?? false,
        autoReplyTemplate: data.autoReplyTemplate,
        autoCreateTask: data.autoCreateTask ?? true,
        defaultTaskType: data.defaultTaskType,
        defaultPriority: data.defaultPriority,
        defaultStatusId: data.defaultStatusId,
        syncInterval: synncInterval,
        defaultAssigneeId: data.defaultAssigneeId,
      },
      include: {
        project: true,
        defaultStatus: true,
        defaultAssignee: { select: ASSIGNEE_SELECT },
        emailAccount: { select: EMAIL_ACCOUNT_SELECT },
      },
    });
  }

  async getInbox(projectId: string) {
    const inbox = await this.prisma.projectInbox.findUnique({
      where: { projectId },
      include: {
        project: true,
        defaultStatus: true,
        defaultAssignee: { select: ASSIGNEE_SELECT },
        emailAccount: { select: EMAIL_ACCOUNT_SELECT },
        _count: {
          select: {
            messages: true,
            rules: true,
          },
        },
      },
    });

    // Just return null (don’t throw)
    return inbox ?? null;
  }

  async updateInbox(projectId: string, data: UpdateInboxDto) {
    const inbox = await this.getInbox(projectId);
    if (!inbox) {
      throw new NotFoundException('Inbox not found for this project');
    }

    // Check if email address is already in use by another project (if changing email)
    if (data.emailAddress && data.emailAddress !== inbox.emailAddress) {
      const existingEmailInbox = await this.prisma.projectInbox.findUnique({
        where: { emailAddress: data.emailAddress },
      });
      if (existingEmailInbox && existingEmailInbox.id !== inbox.id) {
        throw new BadRequestException(
          `Email address ${data.emailAddress} is already in use by another project inbox`,
        );
      }
    }

    if (data.defaultAssigneeId !== inbox.defaultAssigneeId) {
      await this.assertAssignable(projectId, data.defaultAssigneeId);
    }

    return this.prisma.projectInbox.update({
      where: { id: inbox.id },
      data: {
        name: data.name,
        description: data.description,
        emailAddress: data.emailAddress,
        emailSignature: data.emailSignature,
        autoReplyEnabled: data.autoReplyEnabled,
        autoReplyTemplate: data.autoReplyTemplate,
        autoCreateTask: data.autoCreateTask,
        defaultTaskType: data.defaultTaskType,
        defaultPriority: data.defaultPriority,
        defaultStatusId: data.defaultStatusId,
        defaultAssigneeId: data.defaultAssigneeId,
      },
      include: {
        project: true,
        defaultStatus: true,
        defaultAssignee: { select: ASSIGNEE_SELECT },
        emailAccount: { select: EMAIL_ACCOUNT_SELECT },
      },
    });
  }

  async setupEmailAccount(projectId: string, data: SetupEmailDto) {
    const inbox = await this.getInbox(projectId);
    if (!inbox) {
      throw new NotFoundException('Inbox not found for this project');
    }

    // Check if email address is already in use by another project (if changing email)
    if (data.emailAddress && data.emailAddress !== inbox.emailAddress) {
      const existingEmailInbox = await this.prisma.projectInbox.findUnique({
        where: { emailAddress: data.emailAddress },
      });
      if (existingEmailInbox && existingEmailInbox.id !== inbox.id) {
        throw new BadRequestException(
          `Email address ${data.emailAddress} is already in use by another project inbox`,
        );
      }
    }

    await assertMailHostAllowed(data.imapHost, data.imapPort ?? 993, 'imap');
    await assertMailHostAllowed(data.smtpHost, data.smtpPort ?? 587, 'smtp');

    // Encrypt sensitive data
    const encryptedData: any = {
      emailAddress: data.emailAddress,
      displayName: data.displayName,
      imapHost: data.imapHost,
      imapPort: data.imapPort,
      imapUsername: data.imapUsername,
      imapUseSsl: data.imapUseSsl,
      imapTlsRejectUnauth: data.imapTlsRejectUnauth,
      imapTlsMinVersion: data.imapTlsMinVersion,
      imapServername: data.imapServername,
      imapFolder: data.imapFolder || 'INBOX',
      smtpHost: data.smtpHost,
      smtpPort: data.smtpPort,
      smtpUsername: data.smtpUsername,
      smtpTlsRejectUnauth: data.smtpTlsRejectUnauth,
      smtpTlsMinVersion: data.smtpTlsMinVersion,
      smtpServername: data.smtpServername,
      smtpRequireTls: data.smtpRequireTls,
      syncEnabled: true,
    };

    // Encrypt passwords
    if (data.imapPassword) {
      encryptedData.imapPassword = this.crypto.encrypt(data.imapPassword);
    }
    if (data.smtpPassword) {
      encryptedData.smtpPassword = this.crypto.encrypt(data.smtpPassword);
    }
    await this.prisma.projectInbox.update({
      where: { id: inbox.id },
      data: {
        emailAddress: data.emailAddress,
      },
    });
    return this.prisma.emailAccount.upsert({
      where: { projectInboxId: inbox.id },
      create: {
        projectInboxId: inbox.id,
        ...encryptedData,
      },
      update: encryptedData,
      select: {
        id: true,
        emailAddress: true,
        displayName: true,
        syncEnabled: true,
        lastSyncAt: true,
        lastSyncError: true,
        imapHost: true,
        imapPort: true,
        imapUseSsl: true,
        imapServername: true,
        smtpHost: true,
        smtpPort: true,
        smtpServername: true,
        smtpRequireTls: true,
      },
    });
  }

  async getInboxMessages(projectId: string, filters: MessageFiltersDto) {
    const inbox = await this.getInbox(projectId);
    if (!inbox) {
      throw new NotFoundException('Inbox not found for this project');
    }
    const where: Prisma.InboxMessageWhereInput = {
      projectInboxId: inbox.id,
    };

    // Apply filters
    if (filters.status) {
      where.status = filters.status;
    }

    if (!filters.includeSpam) {
      where.isSpam = false;
    }

    if (filters.fromEmail) {
      where.fromEmail = {
        contains: filters.fromEmail,
        mode: 'insensitive',
      };
    }

    if (filters.fromDate || filters.toDate) {
      where.emailDate = {};
      if (filters.fromDate) {
        where.emailDate.gte = new Date(filters.fromDate);
      }
      if (filters.toDate) {
        where.emailDate.lte = new Date(filters.toDate);
      }
    }

    if (filters.search) {
      where.OR = [
        {
          subject: {
            contains: filters.search,
            mode: 'insensitive',
          },
        },
        {
          bodyText: {
            contains: filters.search,
            mode: 'insensitive',
          },
        },
      ];
    }

    if (filters.convertedOnly) {
      where.status = MessageStatus.CONVERTED;
      where.converted = false;
    }

    return this.prisma.inboxMessage.findMany({
      where,
      orderBy: { emailDate: 'desc' },
      include: {
        attachments: {
          select: {
            id: true,
            filename: true,
            mimeType: true,
            size: true,
            storageUrl: true,
          },
        },
        task: {
          select: {
            id: true,
            title: true,
            taskNumber: true,
            status: {
              select: { name: true, color: true },
            },
          },
        },
        convertedByUser: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });
  }

  /**
   * `projectId` is the project from the request path, already authorized by
   * RolesGuard. Matching the message against it is what stops a member of
   * their own project reading another project's mail by pairing their
   * projectId with someone else's messageId.
   */
  async getInboxMessage(messageId: string, projectId: string) {
    const message = await this.prisma.inboxMessage.findFirst({
      where: { id: messageId, projectInbox: { projectId } },
      include: {
        projectInbox: true,
        attachments: true,
        task: true,
        convertedByUser: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    if (!message) {
      throw new NotFoundException('Message not found');
    }

    return message;
  }

  async convertToTask(messageId: string, userId: string, projectId: string) {
    const message = await this.getInboxMessage(messageId, projectId);

    if (message.converted) {
      throw new BadRequestException('Message already converted to task');
    }

    // Check for existing thread. The thread id comes from headers the sender
    // writes, so it only ever matches a task of this project.
    const existingTask = await this.prisma.task.findFirst({
      where: { emailThreadId: message.threadId, projectId },
      include: { project: true },
    });

    if (existingTask) {
      // Add as comment to existing task
      await this.prisma.taskComment.create({
        data: {
          taskId: existingTask.id,
          authorId: userId,
          content: message.bodyText || message.bodyHtml || message.subject,
          emailMessageId: message.messageId,
        },
      });

      // Update message status
      await this.prisma.inboxMessage.update({
        where: { id: messageId },
        data: {
          status: MessageStatus.CONVERTED,
          converted: true,
          convertedAt: new Date(),
          convertedBy: userId,
        },
      });

      return existingTask;
    }

    // Checked again here: the person may have left since the inbox was set up.
    const assigneeId = await this.firstAssignable(projectId, [
      message.projectInbox.defaultAssigneeId,
    ]);

    // Create new task
    const { taskNumber, projectSlug } = await this.getNextTaskNumber(
      message.projectInbox.projectId,
    );
    const slug = this.generateTaskSlug(projectSlug, taskNumber);

    const task = await this.prisma.task.create({
      data: {
        projectId: message.projectInbox.projectId,
        title: message.subject,
        description: message.bodyText || message.bodyHtml,
        type: message.projectInbox.defaultTaskType,
        priority: message.projectInbox.defaultPriority,
        statusId: message.projectInbox.defaultStatusId,
        emailThreadId: message.threadId,
        allowEmailReplies: true,
        inboxMessageId: message.id,
        taskNumber,
        slug,
        assignees: {
          create: assigneeId ? [{ userId: assigneeId }] : [],
        },
        reporters: { create: [{ userId: userId }] },
      },
      include: {
        project: true,
        status: true,
        assignees: { include: { user: { select: ASSIGNEE_SELECT } } },
      },
    });

    // Update message status
    await this.prisma.inboxMessage.update({
      where: { id: messageId },
      data: {
        status: MessageStatus.CONVERTED,
        converted: true,
        convertedAt: new Date(),
        convertedBy: userId,
      },
    });

    // Copy attachments to task if any
    if (message.attachments.length > 0) {
      await this.copyAttachmentsToTask(message.id, task.id);
    }

    return task;
  }

  async updateMessageStatus(messageId: string, status: MessageStatus, projectId: string) {
    // Confirm the message is this project's before writing to it; update()
    // alone takes the id on trust.
    await this.getInboxMessage(messageId, projectId);

    return this.prisma.inboxMessage.update({
      where: { id: messageId },
      data: { status },
    });
  }

  async createRule(projectId: string, data: CreateRuleDto) {
    const inbox = await this.getInbox(projectId);
    if (!inbox) {
      throw new NotFoundException('Inbox not found for this project');
    }
    return this.prisma.inboxRule.create({
      data: {
        projectInboxId: inbox.id,
        name: data.name,
        description: data.description,
        priority: data.priority ?? 0,
        enabled: data.enabled ?? true,
        conditions: data.conditions,
        actions: data.actions,
        stopOnMatch: data.stopOnMatch ?? false,
      },
    });
  }

  async getInboxRules(projectId: string) {
    const inbox = await this.getInbox(projectId);
    if (!inbox) {
      throw new NotFoundException('Inbox not found for this project');
    }
    return this.prisma.inboxRule.findMany({
      where: { projectInboxId: inbox.id },
      orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
    });
  }

  async updateRule(ruleId: string, data: CreateRuleDto, projectId: string) {
    await this.assertRuleBelongsToProject(ruleId, projectId);

    return this.prisma.inboxRule.update({
      where: { id: ruleId },
      data: {
        name: data.name,
        description: data.description,
        priority: data.priority,
        enabled: data.enabled,
        conditions: data.conditions,
        actions: data.actions,
        stopOnMatch: data.stopOnMatch,
      },
    });
  }

  async deleteRule(ruleId: string, projectId: string) {
    await this.assertRuleBelongsToProject(ruleId, projectId);

    return this.prisma.inboxRule.delete({
      where: { id: ruleId },
    });
  }

  private async assertRuleBelongsToProject(ruleId: string, projectId: string) {
    const rule = await this.prisma.inboxRule.findFirst({
      where: { id: ruleId, projectInbox: { projectId } },
      select: { id: true },
    });
    if (!rule) {
      throw new NotFoundException('Rule not found');
    }
  }

  /**
   * Used before anything is done with an email account id taken from a URL,
   * since those ids are not otherwise tied to the project being addressed.
   */
  async assertEmailAccountBelongsToProject(accountId: string, projectId: string) {
    const account = await this.prisma.emailAccount.findFirst({
      where: { id: accountId, projectInbox: { projectId } },
      select: { id: true },
    });
    if (!account) {
      throw new NotFoundException('Email account not found');
    }
  }

  // Helper methods
  private async getNextTaskNumber(
    projectId: string,
  ): Promise<{ taskNumber: number; projectSlug: string }> {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { slug: true },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    const lastTask = await this.prisma.task.findFirst({
      where: { projectId },
      orderBy: { taskNumber: 'desc' },
    });

    return {
      taskNumber: (lastTask?.taskNumber || 0) + 1,
      projectSlug: project.slug,
    };
  }

  private generateTaskSlug(projectSlug: string, taskNumber: number): string {
    return `${projectSlug}-${taskNumber}`;
  }

  private async copyAttachmentsToTask(messageId: string, taskId: string) {
    const messageAttachments = await this.prisma.messageAttachment.findMany({
      where: { messageId },
    });

    const taskAttachments = messageAttachments.map((attachment) => ({
      taskId,
      fileName: attachment.filename,
      filePath: attachment.storagePath,
      fileSize: attachment.size,
      mimeType: attachment.mimeType,
    }));

    if (taskAttachments.length > 0) {
      await this.prisma.taskAttachment.createMany({
        data: taskAttachments,
      });
    }
  }
}
