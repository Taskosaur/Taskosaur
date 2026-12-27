import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { Label, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessControlService } from '../../common/access-control.utils';
import { CreateLabelDto } from './dto/create-label.dto';
import { UpdateLabelDto } from './dto/update-label.dto';
import { AssignLabelDto, AssignMultipleLabelsDto } from './dto/assign-label.dto';

@Injectable()
export class LabelsService {
  constructor(
    private prisma: PrismaService,
    private accessControl: AccessControlService,
  ) {}

  /**
   * Labels follow the project or task they are on. Workspace membership alone
   * does not reach a private project, so it does not reach its labels either.
   */
  private async requireProjectChange(projectId: string, userId: string, action: string) {
    const { canChange } = await this.accessControl.getProjectAccess(projectId, userId);
    if (!canChange) {
      throw new ForbiddenException(`You do not have permission to ${action}`);
    }
  }

  private async requireTaskChange(taskIdOrSlug: string, userId: string) {
    const { task, canChange } = await this.accessControl.getTaskAccess(taskIdOrSlug, userId);
    if (!task) throw new NotFoundException('Task not found');
    if (!canChange) {
      throw new ForbiddenException('You do not have permission to modify labels in this project');
    }
    const { workspaceId } = await this.prisma.project.findUniqueOrThrow({
      where: { id: task.projectId },
      select: { workspaceId: true },
    });
    return { id: task.id, workspaceId };
  }

  async create(createLabelDto: CreateLabelDto, userId: string): Promise<Label> {
    // Check if project exists and user has access
    const project = await this.prisma.project.findUnique({
      where: { id: createLabelDto.projectId },
      select: { workspaceId: true },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    await this.requireProjectChange(
      createLabelDto.projectId,
      userId,
      'create labels in this project',
    );

    try {
      return await this.prisma.$transaction(async (tx) => {
        const label = await tx.label.create({
          data: {
            ...createLabelDto,
            createdBy: userId,
            updatedBy: userId,
          },
          include: {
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
            createdByUser: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
            updatedByUser: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
            _count: {
              select: {
                taskLabels: true,
              },
            },
          },
        });

        // Add label to WorkspaceLabel join table for workspace-level tracking
        await tx.workspaceLabel.create({
          data: {
            workspaceId: project.workspaceId,
            labelId: label.id,
          },
        });

        return label;
      });
    } catch (error) {
      if (error.code === 'P2002') {
        throw new ConflictException('Label with this name already exists in this project');
      }
      throw error;
    }
  }

  async findAll(projectId: string | undefined, userId: string): Promise<Label[]> {
    // The labels of a workspace are shared between its projects, but only those
    // whose project the user can open are listed: a label names its project.
    const reachable = await this.accessControl.getReachableProjectFilter(userId);
    const whereClause: Prisma.LabelWhereInput = {};

    if (projectId) {
      const project = await this.prisma.project.findUnique({
        where: { id: projectId },
        select: { workspaceId: true },
      });

      if (!project) {
        throw new NotFoundException('Project not found');
      }

      await this.accessControl.getProjectAccess(projectId, userId);

      whereClause.OR = [
        { project: { workspaceId: project.workspaceId } },
        { workspaceLabels: { some: { workspaceId: project.workspaceId } } },
      ];
      whereClause.project = reachable;
    } else {
      whereClause.project = {
        AND: [{ workspace: { members: { some: { userId } } } }, reachable],
      };
    }

    return this.prisma.label.findMany({
      where: whereClause,
      include: {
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
        _count: {
          select: {
            taskLabels: true,
          },
        },
      },
      orderBy: {
        name: 'asc',
      },
    });
  }

  async findOne(id: string, userId: string) {
    const reachable = await this.accessControl.getReachableProjectFilter(userId);
    const label = await this.prisma.label.findUnique({
      where: { id },
      include: {
        project: { include: { workspace: true } },
        taskLabels: {
          where: { task: { project: reachable } },
          include: {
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
              },
            },
          },
        },
        _count: {
          select: {
            taskLabels: true,
          },
        },
      },
    });

    if (!label) {
      throw new NotFoundException('Label not found');
    }

    await this.accessControl.getProjectAccess(label.projectId, userId);

    // Flatten nested assignees for API backward compatibility
    return {
      ...label,
      taskLabels: label.taskLabels?.map((tl) => ({
        ...tl,
        task: tl.task
          ? {
              ...tl.task,
              assignees: tl.task.assignees?.map((a: { user?: unknown }) => a.user ?? a),
            }
          : tl.task,
      })),
    };
  }

  async update(id: string, updateLabelDto: UpdateLabelDto, userId: string): Promise<Label> {
    // Verify label exists and user has access
    const label = await this.prisma.label.findUnique({
      where: { id },
      select: { projectId: true },
    });

    if (!label) {
      throw new NotFoundException('Label not found');
    }

    await this.requireProjectChange(label.projectId, userId, 'update labels in this project');

    try {
      const updatedLabel = await this.prisma.label.update({
        where: { id },
        data: {
          ...updateLabelDto,
          updatedBy: userId,
        },
        include: {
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
          createdByUser: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
            },
          },
          updatedByUser: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
            },
          },
          _count: {
            select: {
              taskLabels: true,
            },
          },
        },
      });

      return updatedLabel;
    } catch (error) {
      if (error.code === 'P2002') {
        throw new ConflictException('Label with this name already exists in this project');
      }
      if (error.code === 'P2025') {
        throw new NotFoundException('Label not found');
      }
      throw error;
    }
  }

  async remove(id: string, userId: string): Promise<void> {
    // Verify label exists and user has access
    const label = await this.prisma.label.findUnique({
      where: { id },
      select: { projectId: true },
    });

    if (!label) {
      throw new NotFoundException('Label not found');
    }

    await this.requireProjectChange(label.projectId, userId, 'delete labels in this project');

    try {
      await this.prisma.label.delete({
        where: { id },
      });
    } catch (error) {
      if (error.code === 'P2025') {
        throw new NotFoundException('Label not found');
      }
      throw error;
    }
  }

  // Task Label Management
  async assignLabelToTask(assignLabelDto: AssignLabelDto, userId: string): Promise<void> {
    const { taskId, labelId } = assignLabelDto;

    const task = await this.requireTaskChange(taskId, userId);

    const label = await this.prisma.label.findUnique({
      where: { id: labelId },
      include: {
        project: { select: { workspaceId: true } },
        workspaceLabels: { where: { workspaceId: task.workspaceId } },
      },
    });

    if (!label) {
      throw new NotFoundException('Label not found');
    }

    if (task.workspaceId !== label.project.workspaceId && label.workspaceLabels.length === 0) {
      throw new ConflictException(
        'Task and label must belong to the same workspace or be inherited',
      );
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.taskLabel.create({
          data: {
            taskId: task.id,
            labelId,
          },
        });

        await tx.workspaceLabel.upsert({
          where: {
            workspaceId_labelId: {
              workspaceId: task.workspaceId,
              labelId,
            },
          },
          update: {},
          create: {
            workspaceId: task.workspaceId,
            labelId,
          },
        });
      });
    } catch (error) {
      if (error.code === 'P2002') {
        throw new ConflictException('Label is already assigned to this task');
      }
      throw error;
    }
  }

  async removeLabelFromTask(taskId: string, labelId: string, userId: string): Promise<void> {
    const task = await this.requireTaskChange(taskId, userId);

    try {
      await this.prisma.taskLabel.delete({
        where: {
          taskId_labelId: {
            taskId: task.id,
            labelId,
          },
        },
      });
    } catch (error) {
      if (error.code === 'P2025') {
        throw new NotFoundException('Label assignment not found');
      }
      throw error;
    }
  }

  async assignMultipleLabelsToTask(
    assignMultipleLabelsDto: AssignMultipleLabelsDto,
    userId: string,
  ): Promise<void> {
    const { taskId, labelIds } = assignMultipleLabelsDto;

    // Validate labelIds array is not empty
    if (!labelIds || labelIds.length === 0) {
      throw new BadRequestException('labelIds array cannot be empty');
    }

    const task = await this.requireTaskChange(taskId, userId);

    // Verify all labels exist and belong to the same workspace or are inherited
    const labels = await this.prisma.label.findMany({
      where: {
        id: { in: labelIds },
        OR: [
          { project: { workspaceId: task.workspaceId } },
          { workspaceLabels: { some: { workspaceId: task.workspaceId } } },
        ],
      },
      select: { id: true },
    });

    if (labels.length !== labelIds.length) {
      throw new NotFoundException(
        'One or more labels not found or do not belong to the same workspace',
      );
    }

    // Remove existing labels and add new ones
    await this.prisma.$transaction(async (tx) => {
      // Remove existing labels
      await tx.taskLabel.deleteMany({
        where: { taskId: task.id },
      });

      // Add new labels
      if (labelIds.length > 0) {
        await tx.taskLabel.createMany({
          data: labelIds.map((labelId) => ({
            taskId: task.id,
            labelId,
          })),
        });

        // Track used labels at the workspace level
        await tx.workspaceLabel.createMany({
          data: labelIds.map((labelId) => ({
            workspaceId: task.workspaceId,
            labelId,
          })),
          skipDuplicates: true,
        });
      }
    });
  }

  async getTaskLabels(taskId: string, userId: string): Promise<Label[]> {
    const { task } = await this.accessControl.getTaskAccess(taskId, userId);
    if (!task) throw new NotFoundException('Task not found');

    const taskLabels = await this.prisma.taskLabel.findMany({
      where: { taskId: task.id },
      include: {
        label: {
          include: {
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

    return taskLabels.map((tl) => tl.label);
  }
}
