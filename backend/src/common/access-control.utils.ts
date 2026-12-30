// access-control.utils.ts
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma, Role, Task } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

export interface AccessResult {
  isElevated: boolean;
  role: Role;
  canChange: boolean;
  userId: string;
  scopeId: string;
  scopeType: 'ORGANIZATION' | 'WORKSPACE' | 'PROJECT' | 'TASK';
  isSuperAdmin: boolean;
  task?: Task;
}

@Injectable()
export class AccessControlService {
  constructor(private prisma: PrismaService) {}

  /**
   * Check if user is SUPER_ADMIN by looking up in database
   */
  private async checkSuperAdmin(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });

    return user?.role === 'SUPER_ADMIN';
  }

  /**
   * Generic access checker that routes to appropriate method based on scope
   */
  async getResourceAccess(
    scope: 'organization' | 'workspace' | 'project' | 'task',
    resourceId: string,
    userId: string,
  ): Promise<AccessResult> {
    // Check if user is SUPER_ADMIN first
    const isSuperAdmin = await this.checkSuperAdmin(userId);
    if (isSuperAdmin) {
      const scopeType = scope.toUpperCase() as 'ORGANIZATION' | 'WORKSPACE' | 'PROJECT' | 'TASK';
      return this.createSuperAdminAccess(userId, resourceId, scopeType);
    }

    // Validate scope
    const validScopes = ['organization', 'workspace', 'project', 'task'];
    if (!validScopes.includes(scope)) {
      throw new BadRequestException(
        `Invalid scope: ${scope}. Must be one of: ${validScopes.join(', ')}`,
      );
    }

    switch (scope) {
      case 'organization':
        return this.getOrgAccess(resourceId, userId);
      case 'workspace':
        return this.getWorkspaceAccess(resourceId, userId);
      case 'project':
        return this.getProjectAccess(resourceId, userId);
      case 'task':
        return this.getTaskAccess(resourceId, userId);
      default:
        throw new BadRequestException(`Unsupported scope: ${String(scope)}`);
    }
  }

  /**
   * Create SUPER_ADMIN access result (bypasses all checks)
   */
  private createSuperAdminAccess(
    userId: string,
    scopeId: string,
    scopeType: 'ORGANIZATION' | 'WORKSPACE' | 'PROJECT' | 'TASK',
  ): AccessResult {
    return {
      isElevated: true,
      role: 'SUPER_ADMIN',
      canChange: true,
      userId,
      scopeId,
      scopeType,
      isSuperAdmin: true,
    };
  }

  /**
   * Get organization access for a user
   */
  async getOrgAccess(orgId: string, userId: string): Promise<AccessResult> {
    // Check if user is SUPER_ADMIN
    const isSuperAdmin = await this.checkSuperAdmin(userId);
    if (isSuperAdmin) {
      return this.createSuperAdminAccess(userId, orgId, 'ORGANIZATION');
    }

    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: { ownerId: true, archive: true },
    });

    if (!org) throw new NotFoundException('Organization not found');

    // Organization owner bypass — not if archived
    if (org.ownerId === userId && !org.archive) {
      return {
        isElevated: true,
        role: Role.OWNER,
        canChange: true,
        userId,
        scopeId: orgId,
        scopeType: 'ORGANIZATION',
        isSuperAdmin: false,
      };
    }

    const member = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId: orgId } },
      select: { role: true },
    });

    if (!member) throw new ForbiddenException('Not a member of this organization');

    const isElevated = member.role === Role.MANAGER || member.role === Role.OWNER;
    const canChange = isElevated && !org.archive;

    return {
      isElevated,
      role: member.role,
      canChange,
      userId,
      scopeId: orgId,
      scopeType: 'ORGANIZATION',
      isSuperAdmin: false,
    };
  }

  /**
   * Get workspace access for a user
   */
  async getWorkspaceAccess(workspaceId: string, userId: string): Promise<AccessResult> {
    // Check if user is SUPER_ADMIN
    const isSuperAdmin = await this.checkSuperAdmin(userId);
    if (isSuperAdmin) {
      return this.createSuperAdminAccess(userId, workspaceId, 'WORKSPACE');
    }

    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      include: {
        organization: { select: { ownerId: true } },
      },
    });

    if (!workspace) throw new NotFoundException('Workspace not found');

    const wsMember = await this.prisma.workspaceMember.findUnique({
      where: { userId_workspaceId: { userId, workspaceId } },
      select: { role: true },
    });

    if (!wsMember) {
      throw new ForbiddenException('Not a member of this workspace');
    }

    const org = await this.prisma.organization.findUnique({
      where: { id: workspace.organizationId },
      select: { id: true, archive: true },
    });

    const effectiveRole = wsMember?.role || Role.VIEWER;
    const isElevated = effectiveRole === Role.MANAGER || effectiveRole === Role.OWNER;
    const canChange = isElevated && !org?.archive;

    return {
      isElevated,
      role: effectiveRole,
      canChange,
      userId,
      scopeId: workspaceId,
      scopeType: 'WORKSPACE',
      isSuperAdmin: false,
    };
  }

  /**
   * Get project access for a user
   */
  async getProjectAccess(projectId: string, userId: string): Promise<AccessResult> {
    // Check if user is SUPER_ADMIN
    const isSuperAdmin = await this.checkSuperAdmin(userId);
    if (isSuperAdmin) {
      return this.createSuperAdminAccess(userId, projectId, 'PROJECT');
    }

    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        visibility: true,
        workspaceId: true,
        workspace: {
          select: {
            organizationId: true,
            organization: { select: { ownerId: true } },
          },
        },
      },
    });

    if (!project) throw new NotFoundException('Project not found');

    const org = await this.prisma.organization.findUnique({
      where: { id: project.workspace.organizationId },
      select: { id: true, archive: true },
    });

    // Organization owner bypass — not if archived
    if (project.workspace.organization.ownerId === userId && !org?.archive) {
      return {
        isElevated: true,
        role: Role.OWNER,
        canChange: true,
        userId,
        scopeId: projectId,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    // Check organization membership (MANAGER/OWNER bypass) — not if archived
    const orgMember = await this.prisma.organizationMember.findUnique({
      where: {
        userId_organizationId: {
          userId,
          organizationId: project.workspace.organizationId,
        },
      },
      select: { role: true },
    });

    if (orgMember && (orgMember.role === Role.MANAGER || orgMember.role === Role.OWNER)) {
      return {
        isElevated: true,
        role: orgMember.role,
        canChange: !org?.archive,
        userId,
        scopeId: projectId,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    // Check workspace membership — not if archived
    const wsMember = await this.prisma.workspaceMember.findUnique({
      where: { userId_workspaceId: { userId, workspaceId: project.workspaceId } },
      select: { role: true },
    });

    if (wsMember && (wsMember.role === Role.MANAGER || wsMember.role === Role.OWNER)) {
      return {
        isElevated: true,
        role: wsMember.role,
        canChange: !org?.archive,
        userId,
        scopeId: projectId,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }
    const projectMember = await this.prisma.projectMember.findUnique({
      where: { userId_projectId: { userId, projectId: project.id } },
      select: { role: true },
    });

    if (projectMember) {
      const isElevated = projectMember.role === Role.MANAGER || projectMember.role === Role.OWNER;
      return {
        isElevated,
        role: projectMember.role,
        canChange: projectMember.role !== Role.VIEWER && !org?.archive,
        userId,
        scopeId: projectId,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    // Handle INTERNAL visibility (workspace members get read access)
    if (project.visibility === 'INTERNAL' && wsMember) {
      return {
        isElevated: false,
        role: wsMember.role,
        canChange: false, // Read-only for workspace members
        userId,
        scopeId: projectId,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    // PUBLIC visibility — anyone authenticated gets read-only access
    if (project.visibility === 'PUBLIC') {
      return {
        isElevated: false,
        role: Role.VIEWER,
        canChange: false,
        userId,
        scopeId: projectId,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    // What is left is a PRIVATE project, or an INTERNAL one seen from outside its
    // workspace. Belonging to the organization or workspace around it is not
    // enough: the list queries hide it from this user, and so does this.
    throw new ForbiddenException('Not a member of this project');
  }

  /**
   * Get task access for a user
   */
  async getTaskAccess(taskId: string, userId: string): Promise<AccessResult> {
    // Check if user is SUPER_ADMIN
    const isSuperAdmin = await this.checkSuperAdmin(userId);

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskId);

    const task = await this.prisma.task.findFirst({
      where: isUuid ? { id: taskId } : { slug: taskId },
      include: {
        assignees: { select: { userId: true } },
        reporters: { select: { userId: true } },
        project: {
          select: {
            visibility: true,
            workspaceId: true,
            workspace: {
              select: {
                organizationId: true,
                organization: { select: { ownerId: true } },
              },
            },
          },
        },
      },
    });

    if (!task) throw new NotFoundException('Task not found');

    if (isSuperAdmin) {
      const result = this.createSuperAdminAccess(userId, taskId, 'TASK');
      result.task = task;
      return result;
    }

    const { projectId, project, assignees, reporters } = task;
    const { workspaceId, workspace } = project;
    const { organizationId, organization } = workspace;

    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, archive: true },
    });

    // Organization owner bypass — not if archived
    if (organization.ownerId === userId && !org?.archive) {
      return {
        isElevated: true,
        role: Role.OWNER,
        canChange: true,
        userId,
        scopeId: taskId,
        scopeType: 'TASK',
        isSuperAdmin: false,
        task,
      };
    }

    // Check organization membership first (highest priority) — not if archived
    const orgMember = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { role: true },
    });

    if (orgMember && (orgMember.role === Role.MANAGER || orgMember.role === Role.OWNER)) {
      return {
        isElevated: true,
        role: orgMember.role,
        canChange: !org?.archive,
        userId,
        scopeId: taskId,
        scopeType: 'TASK',
        isSuperAdmin: false,
        task,
      };
    }

    // Check workspace membership — not if archived
    const wsMember = await this.prisma.workspaceMember.findUnique({
      where: { userId_workspaceId: { userId, workspaceId } },
      select: { role: true },
    });

    if (wsMember && (wsMember.role === Role.MANAGER || wsMember.role === Role.OWNER)) {
      return {
        isElevated: true,
        role: wsMember.role,
        canChange: !org?.archive,
        userId,
        scopeId: taskId,
        scopeType: 'TASK',
        isSuperAdmin: false,
        task,
      };
    }

    // Check project membership
    const projectMember = await this.prisma.projectMember.findUnique({
      where: { userId_projectId: { userId, projectId } },
      select: { role: true },
    });

    // Someone named on the task can work on it without joining the project. That
    // covers its author too, for as long as they still belong to the organization.
    const isAssignee = assignees.some((a) => a.userId === userId);
    const isReporter = reporters.some((a) => a.userId === userId);
    const isAuthor = task.createdBy === userId && !!(orgMember || wsMember);
    const isInvolved = isAssignee || isReporter || isAuthor;

    const grant = (role: Role, canChange: boolean): AccessResult => ({
      isElevated: role === Role.MANAGER || role === Role.OWNER,
      role,
      canChange: canChange && !org?.archive,
      userId,
      scopeId: taskId,
      scopeType: 'TASK',
      isSuperAdmin: false,
      task,
    });

    if (projectMember) {
      return grant(projectMember.role, projectMember.role !== Role.VIEWER || isInvolved);
    }

    // From here on the user is not a member of the project, so what they may see
    // follows the project's visibility, the same way it does in the list queries:
    // INTERNAL is readable from the workspace, PUBLIC by anyone signed in, and
    // PRIVATE by nobody else. Organization membership alone never opens it.
    const readableRole =
      project.visibility === 'INTERNAL' && wsMember
        ? wsMember.role
        : project.visibility === 'PUBLIC'
          ? Role.VIEWER
          : null;

    if (!readableRole && !isInvolved) {
      throw new ForbiddenException("Not a member of this task's project");
    }
    return grant(readableRole ?? wsMember?.role ?? orgMember?.role ?? Role.VIEWER, isInvolved);
  }

  /**
   * Get project access by slug
   */
  async getProjectAccessBySlug(slug: string, userId: string): Promise<AccessResult> {
    // Check if user is SUPER_ADMIN
    const isSuperAdmin = await this.checkSuperAdmin(userId);
    if (isSuperAdmin) {
      return this.createSuperAdminAccess(userId, slug, 'PROJECT');
    }

    const project = await this.prisma.project.findUnique({
      where: { slug: slug },
      select: {
        id: true,
        visibility: true,
        workspaceId: true,
        workspace: {
          select: {
            organizationId: true,
            organization: { select: { ownerId: true } },
          },
        },
      },
    });

    if (!project) throw new NotFoundException('Project not found');

    const org = await this.prisma.organization.findUnique({
      where: { id: project.workspace.organizationId },
      select: { id: true, archive: true },
    });

    // Organization owner bypass — not if archived
    if (project.workspace.organization.ownerId === userId && !org?.archive) {
      return {
        isElevated: true,
        role: Role.OWNER,
        canChange: true,
        userId,
        scopeId: slug,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    // Check organization membership first (highest priority) — not if archived
    const orgMember = await this.prisma.organizationMember.findUnique({
      where: {
        userId_organizationId: {
          userId,
          organizationId: project.workspace.organizationId,
        },
      },
      select: { role: true },
    });

    if (orgMember && (orgMember.role === Role.MANAGER || orgMember.role === Role.OWNER)) {
      return {
        isElevated: true,
        role: orgMember.role,
        canChange: !org?.archive,
        userId,
        scopeId: slug,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    // Check workspace membership — not if archived
    const wsMember = await this.prisma.workspaceMember.findUnique({
      where: {
        userId_workspaceId: { userId, workspaceId: project.workspaceId },
      },
      select: { role: true },
    });

    if (wsMember && (wsMember.role === Role.MANAGER || wsMember.role === Role.OWNER)) {
      return {
        isElevated: true,
        role: wsMember.role,
        canChange: !org?.archive,
        userId,
        scopeId: slug,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    const projectMember = await this.prisma.projectMember.findUnique({
      where: { userId_projectId: { userId, projectId: project.id } },
      select: { role: true },
    });

    if (projectMember) {
      const isElevated = projectMember.role === Role.MANAGER || projectMember.role === Role.OWNER;
      return {
        isElevated,
        role: projectMember.role,
        canChange: projectMember.role !== Role.VIEWER && !org?.archive,
        userId,
        scopeId: slug,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    if (project.visibility === 'INTERNAL' && wsMember) {
      return {
        isElevated: false,
        role: wsMember.role,
        canChange: false,
        userId,
        scopeId: slug,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    if (project.visibility === 'PUBLIC') {
      return {
        isElevated: false,
        role: Role.VIEWER,
        canChange: false,
        userId,
        scopeId: slug,
        scopeType: 'PROJECT',
        isSuperAdmin: false,
      };
    }

    // What is left is a PRIVATE project, or an INTERNAL one seen from outside its
    // workspace. Belonging to the organization or workspace around it is not
    // enough: the list queries hide it from this user, and so does this.
    throw new ForbiddenException('Not a member of this project');
  }

  /**
   * Returns a Prisma OR condition for project visibility filtering based on user membership and project settings.
   * This is used in list methods to ensure users only see projects they have access to.
   */
  getProjectVisibilityFilter(userId: string): any[] {
    return [
      // 1. PUBLIC projects are visible to all authenticated users
      { visibility: 'PUBLIC' },
      // 2. INTERNAL projects are visible to all members of the parent workspace
      {
        visibility: 'INTERNAL',
        workspace: {
          members: { some: { userId } },
        },
      },
      // 3. Any project where the user is an explicit project member
      {
        members: { some: { userId } },
      },
      // 4. Any project in a workspace where the user is a workspace MANAGER or OWNER
      {
        workspace: {
          members: {
            some: {
              userId,
              role: { in: ['MANAGER', 'OWNER'] },
            },
          },
        },
      },
    ];
  }

  /**
   * The projects this user can open, by the same rules as getProjectAccess. For
   * filtering lists that sit inside an organization or workspace already checked.
   * Empty for a super admin, so never put it inside an OR: Prisma drops an empty
   * condition there, which leaves only the other branches.
   */
  async getReachableProjectFilter(userId: string): Promise<Prisma.ProjectWhereInput> {
    if (await this.checkSuperAdmin(userId)) return {};
    const elevated = { some: { userId, role: { in: [Role.MANAGER, Role.OWNER] } } };
    return {
      OR: [
        { workspace: { organization: { ownerId: userId } } },
        { workspace: { organization: { members: elevated } } },
        ...(this.getProjectVisibilityFilter(userId) as Prisma.ProjectWhereInput[]),
      ],
    };
  }

  /**
   * Like getReachableProjectFilter, for lists that name no organization,
   * workspace or project. It leaves out PUBLIC projects of organizations and
   * workspaces the user has no part in: they may be opened, but are not theirs.
   */
  async getOwnProjectFilter(userId: string): Promise<Prisma.ProjectWhereInput> {
    if (await this.checkSuperAdmin(userId)) return {};
    return {
      AND: [
        {
          OR: [
            { members: { some: { userId } } },
            { workspace: { members: { some: { userId } } } },
            { workspace: { organization: { members: { some: { userId } } } } },
            { workspace: { organization: { ownerId: userId } } },
          ],
        },
        await this.getReachableProjectFilter(userId),
      ],
    };
  }

  /** Tasks of the user's own projects, and tasks they are named on. */
  async getOwnTaskFilter(userId: string): Promise<Prisma.TaskWhereInput> {
    if (await this.checkSuperAdmin(userId)) return {};
    return {
      OR: [
        { project: await this.getOwnProjectFilter(userId) },
        { assignees: { some: { userId } } },
        { reporters: { some: { userId } } },
      ],
    };
  }

  /**
   * The tasks a bulk operation may even consider for this user. Each one is still
   * checked on its own before it is changed; this only keeps a request for "all"
   * tasks from walking, and then naming, tasks that belong to other tenants.
   */
  async getReachableTaskFilter(userId: string): Promise<Prisma.TaskWhereInput> {
    if (await this.checkSuperAdmin(userId)) return {};
    const elevated = { some: { userId, role: { in: [Role.MANAGER, Role.OWNER] } } };
    return {
      OR: [
        { project: { workspace: { organization: { ownerId: userId } } } },
        { project: { workspace: { organization: { members: elevated } } } },
        { project: { workspace: { members: elevated } } },
        { project: { members: { some: { userId } } } },
        { project: { visibility: 'INTERNAL', workspace: { members: { some: { userId } } } } },
        { assignees: { some: { userId } } },
        { reporters: { some: { userId } } },
        {
          createdBy: userId,
          project: { workspace: { organization: { members: { some: { userId } } } } },
        },
      ],
    };
  }

  /**
   * Returns a Prisma OR condition for task visibility filtering.
   * This logic is tied to project visibility.
   */
  getTaskVisibilityFilter(userId: string): any[] {
    return [
      {
        project: {
          OR: this.getProjectVisibilityFilter(userId),
        },
      },
    ];
  }
}
