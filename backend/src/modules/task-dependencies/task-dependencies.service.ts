import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessControlService } from '../../common/access-control.utils';
import {
  CreateTaskDependencyDto,
  BulkCreateDependenciesDto,
} from './dto/create-task-dependency.dto';
import { UpdateTaskDependencyDto } from './dto/update-task-dependency.dto';
import { TaskDependency, DependencyType, Prisma, Role } from '@prisma/client';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Every method here takes the caller's id and checks it.
 *
 * This module used to check nothing at all. The controller carried only
 * JwtAuthGuard, which authenticates without authorizing, and no handler passed
 * the caller down, so the service resolved tasks and dependencies by id alone.
 * Any authenticated user could therefore read, create, retarget and delete the
 * dependencies of any organization on the instance, and `createdBy` came from
 * the request body, so the attribution was theirs to choose too.
 *
 * The sibling task-comments module already enforced membership on every
 * operation, so this was drift rather than a design decision. Access is now
 * decided by AccessControlService, the same helper the tasks module uses:
 * getTaskAccess throws when the caller cannot see a task, and its `canChange`
 * is what separates reading a dependency from altering one.
 */
@Injectable()
export class TaskDependenciesService {
  private readonly logger = new Logger(TaskDependenciesService.name);

  constructor(
    private prisma: PrismaService,
    private accessControl: AccessControlService,
  ) {}

  private async isSuperAdmin(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    return user?.role === Role.SUPER_ADMIN;
  }

  /**
   * Projects the caller is a member of, directly or through the workspace or
   * organization above them.
   *
   * Deliberately membership only. Single-task paths go through getTaskAccess,
   * which also grants read access to a PUBLIC project's tasks, but a list
   * endpoint that answers without any identifier should return the caller's own
   * data and not everything the instance happens to publish.
   */
  private accessibleProjectFilter(userId: string): Prisma.ProjectWhereInput {
    return {
      OR: [
        { members: { some: { userId } } },
        { workspace: { members: { some: { userId } } } },
        { workspace: { organization: { members: { some: { userId } } } } },
        { workspace: { organization: { ownerId: userId } } },
      ],
    };
  }

  /**
   * Resolves a task by id or slug and confirms the caller may see it. Throws
   * NotFoundException for an unknown task and ForbiddenException when the
   * caller has no access, so an id from another tenant cannot be used as a
   * handle. `forWrite` additionally requires permission to change the task.
   */
  private async assertTaskAccess(
    identifier: string,
    userId: string,
    forWrite: boolean,
  ): Promise<{ id: string }> {
    const access = await this.accessControl.getTaskAccess(identifier, userId);

    if (forWrite && !access.canChange) {
      throw new ForbiddenException('You do not have permission to change this task');
    }

    if (access.task) {
      return { id: access.task.id };
    }

    // getTaskAccess returns the task on every path it takes today; this keeps
    // the method honest if that ever stops being true.
    const isUuid = UUID_REGEX.test(identifier);
    const task = await this.prisma.task.findFirst({
      where: isUuid ? { id: identifier } : { slug: identifier },
      select: { id: true },
    });
    if (!task) {
      throw new NotFoundException('Task not found');
    }
    return task;
  }

  /**
   * A dependency is a statement about two tasks, so changing one needs
   * permission on both ends. Otherwise a reachable task could be used as a
   * lever to freeze or unfreeze one that is not.
   */
  private async assertDependencyAccess(
    dependency: { dependentTaskId: string; blockingTaskId: string },
    userId: string,
    forWrite: boolean,
  ): Promise<void> {
    await this.assertTaskAccess(dependency.dependentTaskId, userId, forWrite);
    await this.assertTaskAccess(dependency.blockingTaskId, userId, forWrite);
  }

  private readonly dependencyInclude = {
    dependentTask: {
      select: {
        id: true,
        title: true,
        slug: true,
        status: { select: { name: true } },
      },
    },
    blockingTask: {
      select: {
        id: true,
        title: true,
        slug: true,
        status: { select: { name: true } },
      },
    },
    createdByUser: {
      select: { id: true, firstName: true, lastName: true, email: true },
    },
  } as const;

  async create(
    createTaskDependencyDto: CreateTaskDependencyDto,
    userId: string,
  ): Promise<TaskDependency> {
    const { dependentTaskId, blockingTaskId, type } = createTaskDependencyDto;

    // Prevent self-dependency
    if (dependentTaskId === blockingTaskId) {
      throw new BadRequestException('A task cannot depend on itself');
    }

    // Resolve both tasks and confirm the caller may change each of them. These
    // run in sequence rather than in parallel so the caller gets the first
    // refusal rather than an unhandled rejection from the second.
    const dependentTask = await this.assertTaskAccess(dependentTaskId, userId, true);
    const blockingTask = await this.assertTaskAccess(blockingTaskId, userId, true);

    // Prevent self-dependency after resolution
    if (dependentTask.id === blockingTask.id) {
      throw new BadRequestException('A task cannot depend on itself');
    }

    // Check if dependency already exists
    const existingDependency = await this.prisma.taskDependency.findUnique({
      where: {
        dependentTaskId_blockingTaskId: {
          dependentTaskId: dependentTask.id,
          blockingTaskId: blockingTask.id,
        },
      },
    });

    if (existingDependency) {
      throw new ConflictException('Dependency relationship already exists');
    }

    // Check for circular dependencies
    await this.validateNoCycles(dependentTask.id, blockingTask.id);

    return this.prisma.taskDependency.create({
      data: {
        type: type || DependencyType.BLOCKS,
        dependentTaskId: dependentTask.id,
        blockingTaskId: blockingTask.id,
        // The authenticated caller, never the `createdBy` in the request body.
        createdBy: userId,
      },
      include: this.dependencyInclude,
    });
  }

  async createBulk(
    bulkCreateDto: BulkCreateDependenciesDto,
    userId: string,
  ): Promise<TaskDependency[]> {
    const results: TaskDependency[] = [];

    for (const dependencyDto of bulkCreateDto.dependencies) {
      try {
        const dependency = await this.create(dependencyDto, userId);
        results.push(dependency);
      } catch (error) {
        this.logger.error(error);
        // Continue with other dependencies if one fails
        this.logger.error(`Failed to create dependency: ${error.message}`);
      }
    }

    return results;
  }

  async findAll(projectId: string | undefined, userId: string): Promise<TaskDependency[]> {
    let where: Prisma.TaskDependencyWhereInput;

    if (projectId) {
      // Throws when the caller is not entitled to the project, so a foreign
      // project id cannot be used to filter someone else's data into view.
      await this.accessControl.getProjectAccess(projectId, userId);
      where = { dependentTask: { projectId } };
    } else if (await this.isSuperAdmin(userId)) {
      where = {};
    } else {
      // Without a filter this returned every organization's rows, each with the
      // creator's email address. Both ends must now be visible to the caller.
      const project = this.accessibleProjectFilter(userId);
      where = {
        AND: [{ dependentTask: { project } }, { blockingTask: { project } }],
      };
    }

    return this.prisma.taskDependency.findMany({
      where,
      include: {
        dependentTask: {
          select: {
            id: true,
            title: true,
            slug: true,
            projectId: true,
            status: { select: { name: true } },
          },
        },
        blockingTask: {
          select: {
            id: true,
            title: true,
            slug: true,
            projectId: true,
            status: { select: { name: true } },
          },
        },
        createdByUser: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(id: string, userId: string): Promise<TaskDependency> {
    const dependency = await this.prisma.taskDependency.findUnique({
      where: { id },
      include: this.dependencyInclude,
    });

    if (!dependency) {
      throw new NotFoundException('Task dependency not found');
    }

    await this.assertDependencyAccess(dependency, userId, false);

    return dependency;
  }

  async getTaskDependencies(
    taskId: string,
    userId: string,
  ): Promise<{
    dependsOn: TaskDependency[];
    blocks: TaskDependency[];
  }> {
    const task = await this.assertTaskAccess(taskId, userId, false);

    // The rows carry the title and status of the task at the other end, so the
    // other end is scoped too rather than taken on trust from the link.
    const otherEnd = (await this.isSuperAdmin(userId))
      ? undefined
      : { project: this.accessibleProjectFilter(userId) };

    const [dependsOn, blocks] = await Promise.all([
      this.prisma.taskDependency.findMany({
        where: { dependentTaskId: task.id, blockingTask: otherEnd },
        include: {
          blockingTask: {
            select: {
              id: true,
              title: true,
              slug: true,
              status: { select: { name: true } },
            },
          },
        },
      }),
      this.prisma.taskDependency.findMany({
        where: { blockingTaskId: task.id, dependentTask: otherEnd },
        include: {
          dependentTask: {
            select: {
              id: true,
              title: true,
              slug: true,
              status: { select: { name: true } },
            },
          },
        },
      }),
    ]);

    return { dependsOn, blocks };
  }

  async getBlockedTasks(taskId: string, userId: string): Promise<TaskDependency[]> {
    const task = await this.assertTaskAccess(taskId, userId, false);

    const otherEnd = (await this.isSuperAdmin(userId))
      ? undefined
      : { project: this.accessibleProjectFilter(userId) };

    return this.prisma.taskDependency.findMany({
      where: { blockingTaskId: task.id, dependentTask: otherEnd },
      include: {
        dependentTask: {
          select: {
            id: true,
            title: true,
            slug: true,
            status: { select: { name: true } },
          },
        },
      },
    });
  }

  async update(
    id: string,
    updateTaskDependencyDto: UpdateTaskDependencyDto,
    userId: string,
  ): Promise<TaskDependency> {
    const existingDependency = await this.prisma.taskDependency.findUnique({
      where: { id },
      select: { id: true, dependentTaskId: true, blockingTaskId: true },
    });

    if (!existingDependency) {
      throw new NotFoundException('Task dependency not found');
    }

    // Permission on the dependency as it stands.
    await this.assertDependencyAccess(existingDependency, userId, true);

    const { dependentTaskId, blockingTaskId, type } = updateTaskDependencyDto;
    const data: Prisma.TaskDependencyUpdateInput = {};
    if (type !== undefined) {
      data.type = type;
    }

    let newDependentId = existingDependency.dependentTaskId;
    let newBlockingId = existingDependency.blockingTaskId;

    if (dependentTaskId || blockingTaskId) {
      // And permission on wherever it is being moved to, so an editable
      // dependency cannot be retargeted onto a task the caller cannot touch.
      if (dependentTaskId) {
        newDependentId = (await this.assertTaskAccess(dependentTaskId, userId, true)).id;
        data.dependentTask = { connect: { id: newDependentId } };
      }
      if (blockingTaskId) {
        newBlockingId = (await this.assertTaskAccess(blockingTaskId, userId, true)).id;
        data.blockingTask = { connect: { id: newBlockingId } };
      }

      // Prevent self-dependency
      if (newDependentId === newBlockingId) {
        throw new BadRequestException('A task cannot depend on itself');
      }

      // Check for circular dependencies
      await this.validateNoCycles(newDependentId, newBlockingId);
    }

    return this.prisma.taskDependency.update({
      where: { id },
      data,
      include: this.dependencyInclude,
    });
  }

  async remove(id: string, userId: string): Promise<void> {
    const dependency = await this.prisma.taskDependency.findUnique({
      where: { id },
      select: { id: true, dependentTaskId: true, blockingTaskId: true },
    });

    if (!dependency) {
      throw new NotFoundException('Task dependency not found');
    }

    await this.assertDependencyAccess(dependency, userId, true);

    await this.prisma.taskDependency.delete({
      where: { id },
    });
  }

  async removeByTasks(
    dependentTaskId: string,
    blockingTaskId: string,
    userId: string,
  ): Promise<void> {
    const dependentTask = await this.assertTaskAccess(dependentTaskId, userId, true);
    const blockingTask = await this.assertTaskAccess(blockingTaskId, userId, true);

    const dependency = await this.prisma.taskDependency.findUnique({
      where: {
        dependentTaskId_blockingTaskId: {
          dependentTaskId: dependentTask.id,
          blockingTaskId: blockingTask.id,
        },
      },
    });

    if (!dependency) {
      throw new NotFoundException('Task dependency not found');
    }

    await this.prisma.taskDependency.delete({
      where: { id: dependency.id },
    });
  }

  async validateNoCycles(dependentTaskId: string, blockingTaskId: string): Promise<void> {
    // To check if adding dependentTaskId -> blockingTaskId creates a cycle,
    // we check if blockingTaskId already depends on dependentTaskId (directly or indirectly).
    const visited = new Set<string>();

    const existsPath = async (currentId: string, targetId: string): Promise<boolean> => {
      if (currentId === targetId) return true;

      visited.add(currentId);

      // Get all tasks that currentId depends on
      const dependencies = await this.prisma.taskDependency.findMany({
        where: { dependentTaskId: currentId },
        select: { blockingTaskId: true },
      });

      for (const dep of dependencies) {
        if (!visited.has(dep.blockingTaskId)) {
          if (await existsPath(dep.blockingTaskId, targetId)) {
            return true;
          }
        }
      }

      return false;
    };

    if (await existsPath(blockingTaskId, dependentTaskId)) {
      throw new BadRequestException(
        'Creating this dependency would result in a circular dependency',
      );
    }
  }

  async getDependencyStats(
    projectId: string,
    userId: string,
  ): Promise<{
    totalDependencies: number;
    blockedTasks: number;
    criticalPath: string[];
  }> {
    const dependencies = await this.findAll(projectId, userId);

    const blockedTaskIds = new Set(dependencies.map((d) => d.dependentTaskId));

    return {
      totalDependencies: dependencies.length,
      blockedTasks: blockedTaskIds.size,
      criticalPath: [], // TODO: Implement critical path calculation
    };
  }
}
