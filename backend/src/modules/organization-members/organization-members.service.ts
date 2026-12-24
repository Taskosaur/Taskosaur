import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { OrganizationMember, Role as OrganizationRole } from '@prisma/client';
import {
  assertAssignableMemberRole,
  assertMembershipIdentityUnchanged,
} from 'src/common/member-role.util';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateOrganizationMemberDto,
  InviteOrganizationMemberDto,
} from './dto/create-organization-member.dto';
import { UpdateOrganizationMemberDto } from './dto/update-organization-member.dto';
import { WorkspaceMembersService } from '../workspace-members/workspace-members.service';
import { hasRequiredRole } from '../../constants/roles';

@Injectable()
export class OrganizationMembersService {
  constructor(
    private prisma: PrismaService,
    private workspaceMembersService: WorkspaceMembersService,
  ) {}

  async create(
    createOrganizationMemberDto: CreateOrganizationMemberDto,
    requestUserId?: string,
  ): Promise<OrganizationMember> {
    const { userId, organizationId, role = OrganizationRole.MEMBER } = createOrganizationMemberDto;
    assertAssignableMemberRole(role);

    // Verify organization exists
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, name: true, ownerId: true },
    });

    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    // Verify user exists
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, firstName: true, lastName: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Permission check if requestUserId is provided
    if (requestUserId) {
      const requestUser = await this.prisma.user.findUnique({
        where: { id: requestUserId },
        select: { role: true },
      });
      const isSuperAdmin = requestUser?.role === OrganizationRole.SUPER_ADMIN;

      if (!isSuperAdmin) {
        const requesterMember = await this.prisma.organizationMember.findUnique({
          where: {
            userId_organizationId: {
              userId: requestUserId,
              organizationId,
            },
          },
        });

        if (!requesterMember) {
          throw new ForbiddenException('You are not a member of this organization');
        }

        const isOwner = organization.ownerId === requestUserId;
        const isAdmin = hasRequiredRole(requesterMember.role, OrganizationRole.MANAGER);

        if (!isOwner && !isAdmin) {
          throw new ForbiddenException('Only organization owners and admins can add members');
        }

        // Role escalation check: only owners/org owners can assign OWNER role
        if (role === OrganizationRole.OWNER) {
          if (!isOwner && requesterMember.role !== OrganizationRole.OWNER) {
            throw new ForbiddenException('Only organization owners can assign the OWNER role');
          }
        }
      }
    }

    try {
      const orgMember = await this.prisma.organizationMember.create({
        data: {
          userId,
          organizationId,
          role,
        },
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
          organization: {
            select: {
              id: true,
              name: true,
              slug: true,
              avatar: true,
            },
          },
        },
      });
      if (orgMember.role === 'MANAGER' || orgMember.role === 'OWNER') {
        const workspaces = await this.prisma.workspace.findMany({
          where: { organizationId },
        });

        const role = orgMember.role;
        const userId = orgMember.userId;

        if (workspaces.length > 0) {
          await Promise.all(
            workspaces.map(async (workspace) => {
              await this.workspaceMembersService.create(
                {
                  userId,
                  role,
                  workspaceId: workspace.id,
                },
                requestUserId,
              );
            }),
          );
        }
      }
      return orgMember;
    } catch (error) {
      console.error(error);
      if (error.code === 'P2002') {
        throw new ConflictException('User is already a member of this organization');
      }
      throw error;
    }
  }

  async inviteByEmail(
    inviteOrganizationMemberDto: InviteOrganizationMemberDto,
    requestUserId?: string,
  ): Promise<OrganizationMember> {
    const { email, organizationId, role = OrganizationRole.MEMBER } = inviteOrganizationMemberDto;

    // Find user by email
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, firstName: true, lastName: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return this.create(
      {
        userId: user.id,
        organizationId,
        role,
      },
      requestUserId,
    );
  }

  async findAll(
    organizationId?: string,
    search?: string,
    requestUserId?: string,
  ): Promise<OrganizationMember[]> {
    if (!requestUserId) {
      throw new ForbiddenException('Unauthenticated');
    }

    const requestUser = await this.prisma.user.findUnique({
      where: { id: requestUserId },
      select: { role: true },
    });
    const isSuperAdmin = requestUser?.role === OrganizationRole.SUPER_ADMIN;

    const whereClause: any = {};

    if (organizationId) {
      // A specific organization was requested: the caller must be a member of
      // it (or a SUPER_ADMIN) to see its members.
      if (!isSuperAdmin) {
        const requesterMember = await this.prisma.organizationMember.findUnique({
          where: {
            userId_organizationId: {
              userId: requestUserId,
              organizationId,
            },
          },
        });

        if (!requesterMember) {
          throw new ForbiddenException('You are not a member of this organization');
        }
      }
      whereClause.organizationId = organizationId;
    } else if (!isSuperAdmin) {
      // No organization filter: restrict the result to the organizations the
      // caller actually belongs to. Without this, omitting organizationId
      // returned every organization's members (with PII) to any user.
      const memberships = await this.prisma.organizationMember.findMany({
        where: { userId: requestUserId },
        select: { organizationId: true },
      });
      whereClause.organizationId = { in: memberships.map((m) => m.organizationId) };
    }

    if (search && search.trim()) {
      whereClause.user = {
        OR: [
          { firstName: { contains: search, mode: 'insensitive' } },
          { lastName: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
        ],
      };
    }

    return this.prisma.organizationMember.findMany({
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
            lastLoginAt: true,
          },
        },
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            avatar: true,
          },
        },
      },
      orderBy: [
        { role: 'asc' }, // Admins first
        { joinedAt: 'asc' },
      ],
    });
  }
  async findAllByOrgSlug(
    slug?: string,
    page?: number,
    limit?: number,
    search?: string,
    requestUserId?: string,
  ): Promise<{
    data: OrganizationMember[];
    total: number;
    page?: number;
    limit?: number;
    roleCounts: {
      OWNER: number;
      MANAGER: number;
      MEMBER: number;
      VIEWER: number;
    };
  }> {
    // An absent filter must never mean "every organization": Prisma drops an
    // undefined condition from the query instead of matching nothing.
    if (typeof slug !== 'string' || !slug.trim()) {
      throw new BadRequestException('Organization slug is required');
    }
    if (!requestUserId) {
      throw new ForbiddenException('Unauthenticated');
    }

    const organization = await this.prisma.organization.findUnique({
      where: { slug },
      select: { id: true },
    });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const requestUser = await this.prisma.user.findUnique({
      where: { id: requestUserId },
      select: { role: true },
    });
    if (requestUser?.role !== OrganizationRole.SUPER_ADMIN) {
      const requesterMember = await this.prisma.organizationMember.findUnique({
        where: {
          userId_organizationId: { userId: requestUserId, organizationId: organization.id },
        },
        select: { id: true },
      });
      if (!requesterMember) {
        throw new ForbiddenException('You are not a member of this organization');
      }
    }

    const isPaginated = !!(page && limit);

    // Build search conditions
    const searchCondition = search
      ? {
          OR: [
            { user: { firstName: { contains: search, mode: 'insensitive' } } },
            { user: { lastName: { contains: search, mode: 'insensitive' } } },
            { user: { email: { contains: search, mode: 'insensitive' } } },
            { user: { username: { contains: search, mode: 'insensitive' } } },
          ],
        }
      : {};

    // Combine base where clause with search
    const whereClause: any = {
      organizationId: organization.id,
      ...searchCondition,
    };

    // Get role counts - Use a simpler where clause without nested relations
    const baseWhereClause = {
      organizationId: organization.id,
    };

    // Get role counts using groupBy with simple where clause
    const roleCounts = await this.prisma.organizationMember.groupBy({
      by: ['role'],
      where: baseWhereClause, // Use base clause without search
      _count: {
        role: true,
      },
    });

    // Transform role counts into object with all roles
    const roleCountsMap = {
      OWNER: 0,
      MANAGER: 0,
      MEMBER: 0,
      VIEWER: 0,
    };

    roleCounts.forEach((item) => {
      if (item.role in roleCountsMap) {
        roleCountsMap[item.role as keyof typeof roleCountsMap] = item._count.role;
      }
    });

    if (!isPaginated) {
      // Return all results if pagination not provided
      const data = await this.prisma.organizationMember.findMany({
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
              lastLoginAt: true,
              username: true,
            },
          },
          organization: {
            select: {
              id: true,
              name: true,
              slug: true,
              avatar: true,
            },
          },
        },
        orderBy: [{ role: 'asc' }, { joinedAt: 'asc' }],
      });

      return { data, total: data.length, roleCounts: roleCountsMap };
    }

    // Pagination case
    const skip = (page - 1) * limit;

    const [data, total] = await this.prisma.$transaction([
      this.prisma.organizationMember.findMany({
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
              lastLoginAt: true,
              username: true,
            },
          },
          organization: {
            select: {
              id: true,
              name: true,
              slug: true,
              avatar: true,
            },
          },
        },
        orderBy: [{ role: 'asc' }, { joinedAt: 'asc' }],
        skip,
        take: limit,
      }),
      this.prisma.organizationMember.count({
        where: whereClause,
      }),
    ]);

    return { data, total, page, limit, roleCounts: roleCountsMap };
  }

  async findOne(id: string, requestUserId?: string): Promise<OrganizationMember> {
    const member = await this.prisma.organizationMember.findUnique({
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
            timezone: true,
            language: true,
            status: true,
            lastLoginAt: true,
            emailVerified: true,
          },
        },
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            description: true,
            avatar: true,
            website: true,
            owner: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    if (!member) {
      throw new NotFoundException('Organization member not found');
    }

    if (requestUserId) {
      const requestUser = await this.prisma.user.findUnique({
        where: { id: requestUserId },
        select: { role: true },
      });
      const isSuperAdmin = requestUser?.role === OrganizationRole.SUPER_ADMIN;

      if (!isSuperAdmin) {
        const requesterMember = await this.prisma.organizationMember.findUnique({
          where: {
            userId_organizationId: {
              userId: requestUserId,
              organizationId: member.organizationId,
            },
          },
        });

        if (!requesterMember) {
          throw new ForbiddenException('You are not a member of this organization');
        }
      }
    }

    return member;
  }

  async findByUserAndOrganization(userId: string, organizationId: string, requestUserId?: string) {
    if (requestUserId) {
      const requestUser = await this.prisma.user.findUnique({
        where: { id: requestUserId },
        select: { role: true },
      });
      const isSuperAdmin = requestUser?.role === OrganizationRole.SUPER_ADMIN;

      if (!isSuperAdmin) {
        const requesterMember = await this.prisma.organizationMember.findUnique({
          where: {
            userId_organizationId: {
              userId: requestUserId,
              organizationId,
            },
          },
        });

        if (!requesterMember) {
          throw new ForbiddenException('You are not a member of this organization');
        }
      }
    }

    return this.prisma.organizationMember.findUnique({
      where: {
        userId_organizationId: {
          userId,
          organizationId,
        },
      },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            avatar: true,
          },
        },
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
      },
    });
  }

  async update(
    id: string,
    updateOrganizationMemberDto: UpdateOrganizationMemberDto,
    requestUserId: string,
  ): Promise<OrganizationMember> {
    assertAssignableMemberRole(updateOrganizationMemberDto.role);

    // Get current member info
    const member = await this.prisma.organizationMember.findUnique({
      where: { id },
      include: {
        organization: {
          select: {
            id: true,
            ownerId: true,
          },
        },
      },
    });

    if (!member) {
      throw new NotFoundException('Organization member not found');
    }

    assertMembershipIdentityUnchanged(member, updateOrganizationMemberDto, [
      'userId',
      'organizationId',
    ]);

    // Check if requester has permission to update
    const requestUser = await this.prisma.user.findUnique({
      where: { id: requestUserId },
      select: { role: true },
    });
    const isSuperAdmin = requestUser?.role === OrganizationRole.SUPER_ADMIN;

    if (!isSuperAdmin) {
      const requesterMember = await this.prisma.organizationMember.findUnique({
        where: {
          userId_organizationId: {
            userId: requestUserId,
            organizationId: member.organizationId,
          },
        },
        include: {
          user: true,
          organization: true,
        },
      });

      if (!requesterMember) {
        throw new ForbiddenException('You are not a member of this organization');
      }

      const isOwner = member.organization.ownerId === requestUserId;
      const isAdmin = hasRequiredRole(requesterMember.role, OrganizationRole.MANAGER);

      if (!isOwner && !isAdmin) {
        throw new ForbiddenException('Only organization owners and admins can update member roles');
      }

      // Role escalation check: only owners/org owners can promote to OWNER role
      if (updateOrganizationMemberDto.role === OrganizationRole.OWNER) {
        if (!isOwner && requesterMember.role !== OrganizationRole.OWNER) {
          throw new ForbiddenException('Only organization owners can assign the OWNER role');
        }
      }
    }

    // Prevent demoting the organization owner
    if (
      member.organization.ownerId === member.userId &&
      updateOrganizationMemberDto.role !== OrganizationRole.OWNER
    ) {
      throw new BadRequestException('Cannot change the role of organization owner');
    }

    const updatedMember = await this.prisma.organizationMember.update({
      where: { id },
      data: {
        role: updateOrganizationMemberDto.role,
        isDefault: updateOrganizationMemberDto.isDefault,
        updatedBy: requestUserId,
      },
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
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            avatar: true,
          },
        },
      },
    });
    const organizationId = updatedMember.organizationId;
    const workspaces = await this.prisma.workspace.findMany({
      where: { organizationId },
    });

    const role = updatedMember.role;
    const userId = updatedMember.userId;
    if (workspaces.length > 0) {
      await Promise.all(
        workspaces.map(async (workspace) => {
          const wsMember = await this.prisma.workspaceMember.findUnique({
            where: {
              userId_workspaceId: { userId, workspaceId: workspace.id },
            },
          });
          if (wsMember) {
            await this.workspaceMembersService.update(
              wsMember.id,
              {
                role,
              },
              requestUserId,
            );
          } else {
            // If they are a MANAGER/OWNER of the org, they should be added to the workspace if not already there
            await this.workspaceMembersService.create(
              {
                userId,
                role,
                workspaceId: workspace.id,
              },
              requestUserId,
            );
          }
        }),
      );
    }
    return updatedMember;
  }

  async remove(id: string, requestUserId: string): Promise<void> {
    // Get current member info
    const member = await this.prisma.organizationMember.findUnique({
      where: { id },
      include: {
        organization: {
          select: {
            id: true,
            ownerId: true,
          },
        },
      },
    });

    if (!member) {
      throw new NotFoundException('Organization member not found');
    }

    // Check if requester has permission to remove
    const requestUser = await this.prisma.user.findUnique({
      where: { id: requestUserId },
      select: { role: true },
    });
    const isSuperAdmin = requestUser?.role === OrganizationRole.SUPER_ADMIN;

    if (!isSuperAdmin) {
      const requesterMember = await this.prisma.organizationMember.findUnique({
        where: {
          userId_organizationId: {
            userId: requestUserId,
            organizationId: member.organizationId,
          },
        },
        include: {
          user: true,
          organization: true,
        },
      });

      if (!requesterMember) {
        throw new ForbiddenException('You are not a member of this organization');
      }

      // Users can remove themselves, or admins/owners can remove others
      const isSelfRemoval = member.userId === requestUserId;
      const isOwner = member.organization.ownerId === requestUserId;
      const isAdmin = hasRequiredRole(requesterMember.role, OrganizationRole.MANAGER);

      if (!isSelfRemoval && !isOwner && !isAdmin) {
        throw new ForbiddenException('You can only remove yourself or you must be an admin/owner');
      }
    }

    // Prevent removing the organization owner
    if (member.organization.ownerId === member.userId) {
      throw new BadRequestException('Cannot remove organization owner from organization');
    }

    // Use transaction to remove member from organization and all related workspaces/projects
    await this.prisma.$transaction(async (prisma) => {
      // Get all workspaces in this organization
      const workspaces = await prisma.workspace.findMany({
        where: { organizationId: member.organizationId },
        select: { id: true },
      });

      const workspaceIds = workspaces.map((w) => w.id);

      // Remove from all workspace memberships in this organization
      await prisma.workspaceMember.deleteMany({
        where: {
          userId: member.userId,
          workspaceId: { in: workspaceIds },
        },
      });

      // Get all projects in these workspaces
      const projects = await prisma.project.findMany({
        where: { workspaceId: { in: workspaceIds } },
        select: { id: true },
      });

      const projectIds = projects.map((p) => p.id);

      // Remove from all project memberships in this organization
      await prisma.projectMember.deleteMany({
        where: {
          userId: member.userId,
          projectId: { in: projectIds },
        },
      });

      // Finally, remove the organization membership
      await prisma.organizationMember.delete({
        where: { id },
      });
    });
  }

  async bulkRemove(memberIds: string[], requestUserId: string): Promise<{ removed: number }> {
    if (!memberIds.length) {
      throw new BadRequestException('No member IDs provided');
    }

    const members = await this.prisma.organizationMember.findMany({
      where: { id: { in: memberIds } },
      include: {
        organization: {
          select: { id: true, ownerId: true },
        },
      },
    });

    if (members.length === 0) {
      throw new NotFoundException('No organization members found for the given IDs');
    }

    const orgIds = [...new Set(members.map((m) => m.organizationId))];
    if (orgIds.length > 1) {
      throw new BadRequestException('All members must belong to the same organization');
    }

    const organizationId = orgIds[0];
    const organization = members[0].organization;

    if (members.some((m) => m.userId === requestUserId)) {
      throw new BadRequestException('Cannot include yourself in bulk removal');
    }

    if (members.some((m) => m.userId === organization.ownerId)) {
      throw new BadRequestException('Cannot remove organization owner');
    }

    const requestUser = await this.prisma.user.findUnique({
      where: { id: requestUserId },
      select: { role: true },
    });
    const isSuperAdmin = requestUser?.role === OrganizationRole.SUPER_ADMIN;

    if (!isSuperAdmin) {
      const requesterMember = await this.prisma.organizationMember.findUnique({
        where: {
          userId_organizationId: { userId: requestUserId, organizationId },
        },
      });

      if (!requesterMember) {
        throw new ForbiddenException('You are not a member of this organization');
      }

      const isOwner = organization.ownerId === requestUserId;
      const isAdmin = hasRequiredRole(requesterMember.role, OrganizationRole.MANAGER);

      if (!isOwner && !isAdmin) {
        throw new ForbiddenException('Only organization owners and admins can bulk remove members');
      }
    }

    const userIds = members.map((m) => m.userId);

    await this.prisma.$transaction(async (prisma) => {
      const workspaces = await prisma.workspace.findMany({
        where: { organizationId },
        select: { id: true },
      });
      const workspaceIds = workspaces.map((w) => w.id);

      if (workspaceIds.length > 0) {
        const projects = await prisma.project.findMany({
          where: { workspaceId: { in: workspaceIds } },
          select: { id: true },
        });
        const projectIds = projects.map((p) => p.id);

        if (projectIds.length > 0) {
          await prisma.projectMember.deleteMany({
            where: {
              userId: { in: userIds },
              projectId: { in: projectIds },
            },
          });
        }

        await prisma.workspaceMember.deleteMany({
          where: {
            userId: { in: userIds },
            workspaceId: { in: workspaceIds },
          },
        });
      }

      await prisma.organizationMember.deleteMany({
        where: { id: { in: memberIds } },
      });
    });

    return { removed: members.length };
  }

  async getUserOrganizations(userId: string, requestUserId?: string) {
    // 1. Get the requester to check their role
    let requesterRole = 'MEMBER';
    if (requestUserId) {
      const requester = await this.prisma.user.findUnique({
        where: { id: requestUserId },
        select: { role: true },
      });
      requesterRole = requester?.role || 'MEMBER';
    }

    // Permission check: users can only see their own organizations unless they are SUPER_ADMIN
    if (requestUserId && userId !== requestUserId && requesterRole !== 'SUPER_ADMIN') {
      throw new ForbiddenException('You can only view your own organizations');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { defaultOrganizationId: true },
    });

    type OrgType = {
      id: string;
      name: string;
      slug: string;
      ownerId: string;
      description: string | null;
      avatar: string | null;
      website: string | null;
      _count: { members: number; workspaces: number };
      createdAt: Date;
      members: Array<{ id: string; role: string; joinedAt: Date }>;
    };

    // 2. If requester is SUPER_ADMIN → fetch all organizations (but they might not be members)
    // Actually, normally even a SUPER_ADMIN wants to see the organizations the user is part of.
    // The previous logic was a bit confused.
    // Let's return organizations where the target user (userId) is a member or owner.

    const organizations: OrgType[] = await this.prisma.organization.findMany({
      where: {
        OR: [{ ownerId: userId }, { members: { some: { userId } } }],
      },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        avatar: true,
        website: true,
        ownerId: true,
        createdAt: true,

        _count: {
          select: {
            members: true,
            workspaces: true,
          },
        },
        members: {
          where: { userId },
          select: {
            id: true,
            role: true,
            joinedAt: true,
          },
          take: 1,
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    // 4. Transform response
    return organizations.map((org) => {
      const isOwner = org.ownerId === userId;
      const memberRecord = org.members[0];

      return {
        id: org.id,
        name: org.name,
        slug: org.slug,
        description: org.description,
        avatar: org.avatar,
        website: org.website,
        _count: org._count,
        userRole: isOwner ? 'OWNER' : memberRecord?.role || 'MEMBER',
        joinedAt: memberRecord?.joinedAt || org.createdAt,
        isOwner,
        isDefault: user?.defaultOrganizationId === org.id,
      };
    });
  }

  async getOrganizationStats(organizationId: string, requestUserId?: string): Promise<any> {
    if (requestUserId) {
      const requestUser = await this.prisma.user.findUnique({
        where: { id: requestUserId },
        select: { role: true },
      });
      const isSuperAdmin = requestUser?.role === OrganizationRole.SUPER_ADMIN;

      if (!isSuperAdmin) {
        const requesterMember = await this.prisma.organizationMember.findUnique({
          where: {
            userId_organizationId: {
              userId: requestUserId,
              organizationId,
            },
          },
        });

        if (!requesterMember) {
          throw new ForbiddenException('You are not a member of this organization');
        }
      }
    }

    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });

    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const [totalMembers, roleStats, recentJoins] = await Promise.all([
      // Total members count
      this.prisma.organizationMember.count({
        where: { organizationId },
      }),

      // Members by role
      this.prisma.organizationMember.groupBy({
        by: ['role'],
        where: { organizationId },
        _count: { role: true },
      }),

      // Recent joins (last 30 days)
      this.prisma.organizationMember.count({
        where: {
          organizationId,
          joinedAt: {
            gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
          },
        },
      }),
    ]);

    return {
      totalMembers,
      roleDistribution: roleStats.reduce(
        (acc, stat) => {
          acc[stat.role] = stat._count.role;
          return acc;
        },
        {} as Record<string, number>,
      ),
      recentJoins,
    };
  }
  async setDefaultOrganizationByOrgAndUser(
    organizationId: string,
    userId: string,
  ): Promise<{ user: any; organization: any }> {
    // First, get the user to check their role
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Verify the organization exists
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        id: true,
        name: true,
        slug: true,
        avatar: true,
      },
    });

    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    // For non-SUPER_ADMIN users, verify they are a member of the organization
    if (user.role !== 'SUPER_ADMIN') {
      const member = await this.prisma.organizationMember.findFirst({
        where: {
          userId,
          organizationId,
        },
      });

      if (!member) {
        throw new NotFoundException('Organization member not found');
      }
    }

    // Update the user's default organization
    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: { defaultOrganizationId: organizationId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        avatar: true,
        status: true,
      },
    });

    return {
      user: updatedUser,
      organization,
    };
  }
}
