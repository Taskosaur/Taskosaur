import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { TaskWatcher, Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessControlService } from '../../common/access-control.utils';
import { CreateTaskWatcherDto, WatchTaskDto, UnwatchTaskDto } from './dto/create-task-watcher.dto';

// The authenticated principal, as populated on the request by JwtAuthGuard.
export interface RequestingUser {
  id: string;
  role?: string;
}

@Injectable()
export class TaskWatchersService {
  private readonly logger = new Logger(TaskWatchersService.name);

  constructor(
    private prisma: PrismaService,
    private accessControl: AccessControlService,
  ) {}

  /**
   * Resolve a task the caller may see. This is the tenant boundary for the whole
   * module: every route that names a task goes through here first.
   */
  private async resolveTask(taskIdOrSlug: string, requestingUser: RequestingUser) {
    const access = await this.accessControl.getTaskAccess(taskIdOrSlug, requestingUser.id);
    if (!access.task) throw new NotFoundException('Task not found');
    return { taskId: access.task.id, canChange: access.canChange };
  }

  /**
   * Anyone may manage their own watch on a task they can see. Doing it for
   * somebody else is an edit to the task, and needs the right to make one.
   */
  private async resolveTaskActingFor(
    taskIdOrSlug: string,
    userId: string,
    requestingUser: RequestingUser,
  ): Promise<string> {
    const { taskId, canChange } = await this.resolveTask(taskIdOrSlug, requestingUser);
    if (userId !== requestingUser.id && !canChange) {
      throw new ForbiddenException('You cannot manage watchers on this task');
    }
    return taskId;
  }

  async create(
    createTaskWatcherDto: CreateTaskWatcherDto,
    requestingUser: RequestingUser,
  ): Promise<TaskWatcher> {
    const { userId } = createTaskWatcherDto;
    const taskId = await this.resolveTaskActingFor(
      createTaskWatcherDto.taskId,
      userId,
      requestingUser,
    );

    // The person being added must be able to see the task as well, or watching
    // it would send them its updates.
    if (userId !== requestingUser.id) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true },
      });
      if (!user) throw new NotFoundException('User not found');
      await this.accessControl.getTaskAccess(taskId, userId);
    }

    try {
      return await this.prisma.taskWatcher.create({
        data: {
          taskId,
          userId,
        },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              avatar: true,
            },
          },
          task: {
            select: {
              id: true,
              title: true,
              slug: true,
              project: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                },
              },
            },
          },
        },
      });
    } catch (error) {
      this.logger.error(error);
      if (error.code === 'P2002') {
        throw new ConflictException('User is already watching this task');
      }
      throw error;
    }
  }

  async watchTask(
    watchTaskDto: WatchTaskDto,
    requestingUser: RequestingUser,
  ): Promise<TaskWatcher> {
    return this.create(watchTaskDto, requestingUser);
  }

  async unwatchTask(unwatchTaskDto: UnwatchTaskDto, requestingUser: RequestingUser): Promise<void> {
    const { userId } = unwatchTaskDto;

    // Stopping your own watch stays possible after losing access to the task;
    // it is how someone who left a project stops hearing from it.
    const taskId =
      userId === requestingUser.id
        ? unwatchTaskDto.taskId
        : await this.resolveTaskActingFor(unwatchTaskDto.taskId, userId, requestingUser);

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskId);
    const watcher = await this.prisma.taskWatcher.findFirst({
      where: { userId, task: isUuid ? { id: taskId } : { slug: taskId } },
      select: { id: true },
    });

    if (!watcher) {
      throw new NotFoundException('Task watcher not found');
    }

    await this.prisma.taskWatcher.delete({ where: { id: watcher.id } });
  }

  async findAll(
    requestingUser: RequestingUser,
    taskId?: string,
    userId?: string,
  ): Promise<TaskWatcher[]> {
    const isSuperAdmin = requestingUser.role === Role.SUPER_ADMIN;
    const whereClause: any = {};
    if (taskId) {
      const { taskId: resolvedId } = await this.resolveTask(taskId, requestingUser);
      whereClause.taskId = resolvedId;
      if (userId) whereClause.userId = userId;
    } else {
      // No task scope: a caller may only list their own watch rows. Prevents
      // enumerating every tenant's watchers.
      whereClause.userId = isSuperAdmin && userId ? userId : requestingUser.id;
    }

    return this.prisma.taskWatcher.findMany({
      where: whereClause,
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            avatar: true,
            status: true,
          },
        },
        task: {
          select: {
            id: true,
            title: true,
            slug: true,
            type: true,
            priority: true,
            status: {
              select: {
                id: true,
                name: true,
                color: true,
                category: true,
              },
            },
            project: {
              select: {
                id: true,
                name: true,
                slug: true,
              },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  async findOne(id: string, requestingUser: RequestingUser): Promise<TaskWatcher> {
    const watcher = await this.prisma.taskWatcher.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            avatar: true,
            bio: true,
            status: true,
          },
        },
        task: {
          select: {
            id: true,
            title: true,
            slug: true,
            description: true,
            type: true,
            priority: true,
            status: {
              select: {
                id: true,
                name: true,
                color: true,
                category: true,
              },
            },
            assignees: {
              select: {
                user: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    avatar: true,
                  },
                },
              },
            },
            reporters: {
              select: {
                user: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    avatar: true,
                  },
                },
              },
            },
            project: {
              select: {
                id: true,
                name: true,
                slug: true,
                workspace: {
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!watcher) {
      throw new NotFoundException('Task watcher not found');
    }

    // The caller may read the watcher only if it is their own or they can
    // access the watched task. A cross-tenant read is reported as Not Found so
    // the endpoint does not confirm the existence of another tenant's record.
    const isOwner = watcher.userId === requestingUser.id;
    if (!isOwner) {
      await this.resolveTask(watcher.taskId, requestingUser).catch(() => {
        throw new NotFoundException('Task watcher not found');
      });
    }

    return watcher;
  }

  async getTaskWatchers(
    taskIdOrSlug: string,
    requestingUser: RequestingUser,
  ): Promise<TaskWatcher[]> {
    const { taskId } = await this.resolveTask(taskIdOrSlug, requestingUser);

    return this.prisma.taskWatcher.findMany({
      where: { taskId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            avatar: true,
            status: true,
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
  }

  async getUserWatchedTasks(
    userId: string,
    requestingUser: RequestingUser,
  ): Promise<TaskWatcher[]> {
    // The result carries whole tasks, from every project the person watches.
    if (userId !== requestingUser.id && requestingUser.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('You can only list your own watched tasks');
    }

    // Verify user exists
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return this.prisma.taskWatcher.findMany({
      where: { userId },
      include: {
        task: {
          select: {
            id: true,
            title: true,
            slug: true,
            description: true,
            type: true,
            priority: true,
            dueDate: true,
            status: {
              select: {
                id: true,
                name: true,
                color: true,
                category: true,
              },
            },
            assignees: {
              select: {
                user: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    avatar: true,
                  },
                },
              },
            },
            project: {
              select: {
                id: true,
                name: true,
                slug: true,
                workspace: {
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                    organization: {
                      select: {
                        id: true,
                        name: true,
                        slug: true,
                      },
                    },
                  },
                },
              },
            },
            _count: {
              select: {
                comments: true,
                watchers: true,
              },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  async isUserWatchingTask(
    userId: string,
    taskIdOrSlug: string,
    requestingUser: RequestingUser,
  ): Promise<boolean> {
    const { taskId } = await this.resolveTask(taskIdOrSlug, requestingUser);
    const watcher = await this.prisma.taskWatcher.findUnique({
      where: { taskId_userId: { taskId, userId } },
      select: { id: true },
    });
    return !!watcher;
  }

  async remove(id: string, requestUserId: string): Promise<void> {
    // Get watcher info
    const watcher = await this.prisma.taskWatcher.findUnique({
      where: { id },
      select: { id: true, userId: true, taskId: true },
    });

    if (!watcher) {
      throw new NotFoundException('Task watcher not found');
    }

    // Only the watcher themselves can remove their watch (or admins can remove any)
    // For now, only allow self-removal
    if (watcher.userId !== requestUserId) {
      throw new ForbiddenException('You can only remove your own watch on tasks');
    }

    await this.prisma.taskWatcher.delete({
      where: { id },
    });
  }

  async toggleWatch(
    taskIdOrSlug: string,
    userId: string,
    requestingUser: RequestingUser,
  ): Promise<{ isWatching: boolean; watcher?: TaskWatcher }> {
    const taskId = await this.resolveTaskActingFor(taskIdOrSlug, userId, requestingUser);

    if (await this.isUserWatchingTask(userId, taskId, requestingUser)) {
      await this.unwatchTask({ taskId, userId }, requestingUser);
      return { isWatching: false };
    }
    const watcher = await this.watchTask({ taskId, userId }, requestingUser);
    return { isWatching: true, watcher };
  }

  async getWatcherStats(
    requestingUser: RequestingUser,
    taskIdOrSlug?: string,
    userId?: string,
  ): Promise<any> {
    const whereClause: { taskId?: string; userId?: string } = {};
    let taskId: string | undefined;
    if (taskIdOrSlug) {
      taskId = (await this.resolveTask(taskIdOrSlug, requestingUser)).taskId;
      whereClause.taskId = taskId;
      if (userId) whereClause.userId = userId;
    } else if (requestingUser.role === Role.SUPER_ADMIN) {
      if (userId) whereClause.userId = userId;
    } else {
      // Without a task to check access on, the only rows a caller may count are
      // their own.
      whereClause.userId = requestingUser.id;
    }

    const [totalWatchers, watchersByTask, recentWatches] = await Promise.all([
      // Total watchers count
      this.prisma.taskWatcher.count({
        where: whereClause,
      }),

      // Watchers grouped by task (if no specific task filter)
      !taskId
        ? this.prisma.taskWatcher.groupBy({
            by: ['taskId'],
            where: whereClause,
            _count: { taskId: true },
            orderBy: { _count: { taskId: 'desc' } },
            take: 10,
          })
        : Promise.resolve([]),

      // Recent watches (last 7 days)
      this.prisma.taskWatcher.count({
        where: {
          ...whereClause,
          createdAt: {
            gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
          },
        },
      }),
    ]);

    return {
      totalWatchers,
      mostWatchedTasks: watchersByTask.length > 0 ? watchersByTask : undefined,
      recentWatches,
    };
  }
}
