import {
  Injectable,
  NotFoundException,
  Logger,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { InjectQueue } from '../queue/decorators/inject-queue.decorator';
import { IQueue } from '../queue/interfaces/queue.interface';
import { CreateAutomationRuleDto } from './dto/create-automation-rule.dto';
import { UpdateAutomationRuleDto } from './dto/update-automation-rule.dto';
import {
  AutomationRule,
  Prisma,
  RuleExecution,
  TriggerType,
  ActionType,
  TaskPriority,
} from '@prisma/client';
import { EventsGateway } from '../../gateway/events.gateway';
import { AccessControlService } from '../../common/access-control.utils';

/** The containers a rule belongs to, always filled in down to the organization. */
interface RuleScope {
  organizationId: string;
  workspaceId: string | null;
  projectId: string | null;
}

type ScopeInput = {
  organizationId?: string | null;
  workspaceId?: string | null;
  projectId?: string | null;
};

const RULE_INCLUDE = {
  createdByUser: {
    select: { id: true, firstName: true, lastName: true, email: true },
  },
  organization: {
    select: { id: true, name: true },
  },
  workspace: {
    select: { id: true, name: true },
  },
  project: {
    select: { id: true, name: true, slug: true },
  },
} satisfies Prisma.AutomationRuleInclude;

/**
 * Automation rules are tenant configuration, and this service used to treat
 * them as if they were not.
 *
 * Every route authenticated and stopped there: the methods took an id or an
 * optional filter and never a caller, so any registered user could list every
 * organization's rules (with the creators' names and emails), rewrite them,
 * toggle them and delete them. Create accepted any organization, workspace or
 * project id, and the creator id, from the body.
 *
 * Now every method takes the caller. A rule is read by members of the most
 * specific container it belongs to (and of its organization), and is written
 * only by a MANAGER or OWNER there. The scope a rule is created in or moved to
 * is authorized the same way and normalized, so the stored organization,
 * workspace and project always agree with one another. A rule with no scope at
 * all is refused: getActiveRules treats a null projectId as a global rule that
 * fires on every project's tasks.
 */
@Injectable()
export class AutomationService {
  private readonly logger = new Logger(AutomationService.name);

  constructor(
    private prisma: PrismaService,
    private eventsGateway: EventsGateway,
    private accessControl: AccessControlService,
    @InjectQueue('automation') private automationQueue: IQueue,
  ) {}

  /**
   * Resolve the containers named in the input to a consistent scope. The most
   * specific id wins and the rest are derived from it; any id that was also
   * sent must agree with what was derived, otherwise a rule could claim one
   * organization while acting on another's project.
   */
  private async resolveScope(input: ScopeInput): Promise<RuleScope> {
    const { organizationId, workspaceId, projectId } = input;

    if (projectId) {
      const project = await this.prisma.project.findUnique({
        where: { id: projectId },
        select: { workspaceId: true, workspace: { select: { organizationId: true } } },
      });
      if (!project) throw new NotFoundException('Project not found');
      if (workspaceId && workspaceId !== project.workspaceId) {
        throw new BadRequestException('Project does not belong to the given workspace');
      }
      if (organizationId && organizationId !== project.workspace.organizationId) {
        throw new BadRequestException('Project does not belong to the given organization');
      }
      return {
        organizationId: project.workspace.organizationId,
        workspaceId: project.workspaceId,
        projectId,
      };
    }

    if (workspaceId) {
      const workspace = await this.prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { organizationId: true },
      });
      if (!workspace) throw new NotFoundException('Workspace not found');
      if (organizationId && organizationId !== workspace.organizationId) {
        throw new BadRequestException('Workspace does not belong to the given organization');
      }
      return { organizationId: workspace.organizationId, workspaceId, projectId: null };
    }

    if (organizationId) {
      return { organizationId, workspaceId: null, projectId: null };
    }

    throw new BadRequestException(
      'An automation rule must belong to an organization, workspace or project',
    );
  }

  /** The scope of a stored rule, or null for a legacy rule with none. */
  private async scopeOfRule(rule: AutomationRule): Promise<RuleScope | null> {
    if (!rule.organizationId && !rule.workspaceId && !rule.projectId) return null;
    return this.resolveScope({
      projectId: rule.projectId,
      workspaceId: rule.projectId ? null : rule.workspaceId,
      organizationId: rule.projectId || rule.workspaceId ? null : rule.organizationId,
    });
  }

  /**
   * Throws unless the caller may read (forWrite false) or change (forWrite
   * true) rules in the scope. Reading needs membership of the organization and
   * access to the most specific container; a PUBLIC project's read-only access
   * for strangers does not extend to its automation configuration. Writing
   * needs MANAGER or OWNER on the most specific container.
   */
  private async assertScopeAccess(
    scope: RuleScope | null,
    userId: string,
    forWrite: boolean,
  ): Promise<void> {
    if (!scope) {
      // A legacy rule with no scope applies everywhere; only an instance
      // administrator can see or change it.
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { role: true },
      });
      if (user?.role !== 'SUPER_ADMIN') throw new NotFoundException('Automation rule not found');
      return;
    }

    await this.accessControl.getOrgAccess(scope.organizationId, userId);

    const access = scope.projectId
      ? await this.accessControl.getProjectAccess(scope.projectId, userId)
      : scope.workspaceId
        ? await this.accessControl.getWorkspaceAccess(scope.workspaceId, userId)
        : await this.accessControl.getOrgAccess(scope.organizationId, userId);

    if (forWrite && !(access.isElevated && access.canChange)) {
      throw new ForbiddenException('Managing automation rules requires the Manager role');
    }
  }

  private async canRead(rule: AutomationRule, userId: string): Promise<boolean> {
    try {
      await this.assertScopeAccess(await this.scopeOfRule(rule), userId, false);
      return true;
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) return false;
      throw error;
    }
  }

  /** Load a rule and authorize the caller against it, or 404/403. */
  private async loadAuthorized(
    id: string,
    userId: string,
    forWrite: boolean,
  ): Promise<AutomationRule> {
    const rule = await this.prisma.automationRule.findUnique({ where: { id } });
    if (!rule) throw new NotFoundException('Automation rule not found');
    await this.assertScopeAccess(await this.scopeOfRule(rule), userId, forWrite);
    return rule;
  }

  async create(dto: CreateAutomationRuleDto, userId: string): Promise<AutomationRule> {
    const scope = await this.resolveScope(dto);
    await this.assertScopeAccess(scope, userId, true);

    // Fields are copied one by one rather than spreading the body, and the
    // creator is the caller: the body's createdBy is ignored.
    return this.prisma.automationRule.create({
      data: {
        name: dto.name,
        description: dto.description,
        triggerType: dto.triggerType,
        triggerConfig: dto.triggerConfig,
        actionType: dto.actionType,
        actionConfig: dto.actionConfig,
        status: dto.status,
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        createdBy: userId,
      },
      include: RULE_INCLUDE,
    });
  }

  async findAll(
    userId: string,
    organizationId?: string,
    workspaceId?: string,
    projectId?: string,
  ): Promise<AutomationRule[]> {
    const where: Prisma.AutomationRuleWhereInput = {};

    if (projectId || workspaceId || organizationId) {
      // A filter names a container: the caller must be able to read it.
      const scope = await this.resolveScope({ organizationId, workspaceId, projectId });
      await this.assertScopeAccess(scope, userId, false);
      if (projectId) where.projectId = projectId;
      else if (workspaceId) where.workspaceId = workspaceId;
      else where.organizationId = organizationId;
    } else {
      // No filter used to mean every organization's rules. Now it means the
      // organizations the caller belongs to.
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { role: true },
      });
      if (user?.role !== 'SUPER_ADMIN') {
        const orgs = await this.prisma.organization.findMany({
          where: {
            OR: [{ ownerId: userId }, { members: { some: { userId } } }],
          },
          select: { id: true },
        });
        where.organizationId = { in: orgs.map((o) => o.id) };
      }
    }

    const rules = await this.prisma.automationRule.findMany({
      where,
      include: RULE_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });

    // Within an organization or workspace, a rule scoped to a narrower
    // container is shown only to callers who can read that container.
    const visible: AutomationRule[] = [];
    for (const rule of rules) {
      if (await this.canRead(rule, userId)) visible.push(rule);
    }
    return visible;
  }

  async findOne(id: string, userId: string): Promise<AutomationRule> {
    await this.loadAuthorized(id, userId, false);

    const rule = await this.prisma.automationRule.findUnique({
      where: { id },
      include: {
        ...RULE_INCLUDE,
        executions: {
          take: 10,
          orderBy: { createdAt: 'desc' },
          include: {
            triggeredBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
          },
        },
      },
    });

    if (!rule) {
      throw new NotFoundException('Automation rule not found');
    }

    return rule;
  }

  async update(
    id: string,
    updateData: UpdateAutomationRuleDto,
    userId: string,
  ): Promise<AutomationRule> {
    await this.loadAuthorized(id, userId, true);

    const data: Prisma.AutomationRuleUncheckedUpdateInput = { updatedBy: userId };
    if (updateData.name !== undefined) data.name = updateData.name;
    if (updateData.description !== undefined) data.description = updateData.description;
    if (updateData.triggerType !== undefined) data.triggerType = updateData.triggerType;
    if (updateData.triggerConfig !== undefined) data.triggerConfig = updateData.triggerConfig;
    if (updateData.actionType !== undefined) data.actionType = updateData.actionType;
    if (updateData.actionConfig !== undefined) data.actionConfig = updateData.actionConfig;
    if (updateData.status !== undefined) data.status = updateData.status;

    // Moving a rule is creating it somewhere else: the destination is
    // authorized as for create, and replaces the old scope as a whole.
    if (
      updateData.organizationId !== undefined ||
      updateData.workspaceId !== undefined ||
      updateData.projectId !== undefined
    ) {
      const scope = await this.resolveScope(updateData);
      await this.assertScopeAccess(scope, userId, true);
      data.organizationId = scope.organizationId;
      data.workspaceId = scope.workspaceId;
      data.projectId = scope.projectId;
    }

    return this.prisma.automationRule.update({
      where: { id },
      data,
      include: {
        createdByUser: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
      },
    });
  }

  async remove(id: string, userId: string): Promise<void> {
    await this.loadAuthorized(id, userId, true);

    await this.prisma.automationRule.delete({
      where: { id },
    });
  }

  async toggleStatus(id: string, userId: string): Promise<AutomationRule> {
    const rule = await this.loadAuthorized(id, userId, true);
    const newStatus = rule.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';

    return this.prisma.automationRule.update({
      where: { id },
      data: { status: newStatus, updatedBy: userId },
    });
  }

  // Automation execution methods
  async executeRule(
    rule: AutomationRule,
    triggerData: any,
    triggeredById?: string,
  ): Promise<RuleExecution> {
    const startTime = Date.now();
    let success = false;
    let errorMessage: string | null = null;
    let actionResult: any = null;

    try {
      // Execute the action based on the rule configuration
      actionResult = await this.performAction(rule, triggerData);
      success = true;

      // Update rule execution count
      await this.prisma.automationRule.update({
        where: { id: rule.id },
        data: {
          executionCount: { increment: 1 },
          lastExecuted: new Date(),
        },
      });
    } catch (error) {
      console.error(error);
      success = false;
      errorMessage = error.message;
    }

    const executionTime = Date.now() - startTime;

    // Record the execution
    const execution = await this.prisma.ruleExecution.create({
      data: {
        ruleId: rule.id,
        success,
        errorMessage,
        executionTime,
        triggerData,
        actionResult,
        triggeredById,
        createdBy: triggeredById || rule.createdBy,
      },
    });

    return execution;
  }

  private async performAction(rule: AutomationRule, triggerData: any): Promise<any> {
    const { actionType, actionConfig } = rule;

    if (!actionConfig) {
      throw new Error('Action configuration is required');
    }

    const config = actionConfig as any;

    switch (actionType) {
      case ActionType.ASSIGN_TASK:
        return this.assignTask(triggerData.taskId as string, config.assigneeId as string[]);

      case ActionType.CHANGE_STATUS:
        return this.changeTaskStatus(triggerData.taskId as string, config.statusId as string);

      case ActionType.ADD_LABEL:
        return this.addLabel(triggerData.taskId as string, config.labelId as string);

      case ActionType.SEND_NOTIFICATION:
        return this.sendNotification(
          config.userId as string,
          config.message as string,
          triggerData,
        );

      case ActionType.ADD_COMMENT:
        return this.addComment(
          triggerData.taskId as string,
          config.content as string,
          rule.createdBy || '',
        );

      case ActionType.CHANGE_PRIORITY:
        return this.changePriority(triggerData.taskId as string, config.priority as TaskPriority);

      case ActionType.SET_DUE_DATE:
        return this.setDueDate(triggerData.taskId as string, config.dueDate as string);

      default:
        throw new Error(`Unsupported action type: ${actionType}`);
    }
  }

  private async assignTask(taskId: string, assigneeIds: string[]): Promise<any> {
    const task = await this.prisma.task.update({
      where: { id: taskId },
      data: {
        assignees: {
          deleteMany: {},
          create: assigneeIds.map((id) => ({ userId: id })),
        },
      },
      include: {
        project: { select: { id: true } },
        assignees: {
          select: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                avatar: true,
              },
            },
          },
        },
      },
    });

    // Send real-time notification
    task.assignees.forEach((assignee) => {
      this.eventsGateway.emitTaskAssigned(task.project.id, taskId, {
        assigneeId: assignee.user.id,
        assignee: {
          id: assignee.user.id,
          firstName: assignee.user.firstName,
          lastName: assignee.user.lastName,
          email: assignee.user.email,
          avatar: assignee.user.avatar,
        },
      });
    });

    return { taskId, assigneeIds, success: true };
  }

  private async changeTaskStatus(taskId: string, statusId: string): Promise<any> {
    const task = await this.prisma.task.update({
      where: { id: taskId },
      data: { statusId },
      include: {
        project: { select: { id: true } },
        status: { select: { id: true, name: true, color: true } },
      },
    });

    // Send real-time notification
    this.eventsGateway.emitTaskStatusChanged(task.project.id, taskId, {
      statusId,
      status: task.status,
    });

    return { taskId, statusId, success: true };
  }

  private async addLabel(taskId: string, labelId: string): Promise<any> {
    // Get the task to find who created it for audit purposes
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { createdBy: true },
    });

    const taskLabel = await this.prisma.taskLabel.create({
      data: {
        taskId,
        labelId,
        createdBy: task?.createdBy || '',
      },
      include: {
        label: { select: { id: true, name: true, color: true } },
      },
    });

    return { taskId, labelId, label: taskLabel.label, success: true };
  }

  private sendNotification(userId: string, message: string, triggerData: any): any {
    // Send real-time notification via WebSocket
    this.eventsGateway.emitNotification(userId, {
      type: 'automation',
      message,
      data: triggerData,
    });

    return { userId, message, success: true };
  }

  private async addComment(taskId: string, content: string, authorId: string): Promise<any> {
    const comment = await this.prisma.taskComment.create({
      data: {
        taskId,
        content,
        authorId,
        createdBy: authorId,
      },
      include: {
        task: { select: { project: { select: { id: true } } } },
        author: { select: { id: true, firstName: true, lastName: true } },
      },
    });

    // Send real-time notification
    this.eventsGateway.emitCommentAdded(comment.task.project.id, taskId, comment);

    return { taskId, commentId: comment.id, success: true };
  }

  private async changePriority(taskId: string, priority: TaskPriority): Promise<any> {
    const task = await this.prisma.task.update({
      where: { id: taskId },
      data: { priority },
      include: { project: { select: { id: true } } },
    });

    this.eventsGateway.emitTaskUpdated(task.project.id, taskId, { priority });

    return { taskId, priority, success: true };
  }

  private async setDueDate(taskId: string, dueDate: string): Promise<any> {
    const task = await this.prisma.task.update({
      where: { id: taskId },
      data: { dueDate: new Date(dueDate) },
      include: { project: { select: { id: true } } },
    });

    this.eventsGateway.emitTaskUpdated(task.project.id, taskId, { dueDate });

    return { taskId, dueDate, success: true };
  }

  // Event handlers for triggering automation
  async handleTaskCreated(task: any): Promise<void> {
    const rules = await this.getActiveRules(TriggerType.TASK_CREATED, task.projectId as string);

    for (const rule of rules) {
      if (this.checkTriggerConditions(rule, task)) {
        await this.queueRuleExecution(
          rule.id,
          TriggerType.TASK_CREATED,
          { taskId: task.id, task },
          task.reporterId as string,
        );
      }
    }
  }

  async handleTaskUpdated(taskId: string, updates: any, userId: string): Promise<void> {
    const rules = await this.getActiveRules(TriggerType.TASK_UPDATED);

    for (const rule of rules) {
      if (this.checkTriggerConditions(rule, { taskId, updates })) {
        await this.queueRuleExecution(
          rule.id,
          TriggerType.TASK_UPDATED,
          { taskId, updates },
          userId,
        );
      }
    }
  }

  async handleTaskStatusChanged(taskId: string, statusChange: any, userId: string): Promise<void> {
    const rules = await this.getActiveRules(TriggerType.TASK_STATUS_CHANGED);

    for (const rule of rules) {
      if (this.checkTriggerConditions(rule, { taskId, statusChange })) {
        await this.queueRuleExecution(
          rule.id,
          TriggerType.TASK_STATUS_CHANGED,
          { taskId, statusChange },
          userId,
        );
      }
    }
  }

  async handleTaskAssigned(taskId: string, assigneeId: string, userId: string): Promise<void> {
    const rules = await this.getActiveRules(TriggerType.TASK_ASSIGNED);

    for (const rule of rules) {
      if (this.checkTriggerConditions(rule, { taskId, assigneeId })) {
        await this.queueRuleExecution(
          rule.id,
          TriggerType.TASK_ASSIGNED,
          { taskId, assigneeId },
          userId,
        );
      }
    }
  }

  private async queueRuleExecution(
    ruleId: string,
    triggerType: TriggerType,
    triggerData: any,
    triggeredById?: string,
  ): Promise<void> {
    try {
      await this.automationQueue.add(
        'execute-rule',
        {
          ruleId,
          triggerType,
          triggerData,
          triggeredById,
        },
        {
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 2000,
          },
          removeOnComplete: 10,
          removeOnFail: 5,
        },
      );

      this.logger.log(`Queued automation rule ${ruleId} for trigger ${triggerType}`);
    } catch (error) {
      this.logger.error(`Failed to queue automation rule ${ruleId}:`, error);
    }
  }

  private getActiveRules(triggerType: TriggerType, projectId?: string): Promise<AutomationRule[]> {
    const where: any = {
      status: 'ACTIVE',
      triggerType,
    };

    if (projectId) {
      where.OR = [
        { projectId },
        { projectId: null }, // Global rules
      ];
    }

    return this.prisma.automationRule.findMany({ where });
  }

  private checkTriggerConditions(rule: AutomationRule, data: any): boolean {
    if (!rule.triggerConfig) return true;

    const config = rule.triggerConfig as any;

    // Check task type condition
    if (config.taskType && data.task?.type !== config.taskType) {
      return false;
    }

    // Check priority condition
    if (config.priority && data.task?.priority !== config.priority) {
      return false;
    }

    // Check project condition
    if (config.projectId && data.task?.projectId !== config.projectId) {
      return false;
    }

    // Check assignee condition
    if (config.assigneeId && data.task?.assigneeId !== config.assigneeId) {
      return false;
    }

    return true;
  }

  async getExecutionStats(ruleId: string, userId: string): Promise<any> {
    const [rule, executions] = await Promise.all([
      this.findOne(ruleId, userId),
      this.prisma.ruleExecution.findMany({
        where: { ruleId },
        select: {
          success: true,
          executionTime: true,
          createdAt: true,
        },
      }),
    ]);

    const successCount = executions.filter((e) => e.success).length;
    const failureCount = executions.length - successCount;
    const avgExecutionTime =
      executions.length > 0
        ? executions.reduce((sum, e) => sum + e.executionTime, 0) / executions.length
        : 0;

    return {
      ruleId,
      ruleName: rule.name,
      totalExecutions: executions.length,
      successCount,
      failureCount,
      successRate: executions.length > 0 ? (successCount / executions.length) * 100 : 0,
      avgExecutionTime,
      lastExecuted: rule.lastExecuted,
    };
  }
}
