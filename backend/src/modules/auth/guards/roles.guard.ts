// roles.guard.ts
import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role as PrismaRole } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ROLE_RANK } from 'src/common/decorator/role-order';
import { ROLES_KEY } from 'src/common/decorator/roles.decorator';
import { SCOPE_KEY, ScopeType } from 'src/common/decorator/scope.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest<GuardedRequest>();
    const user = req.user;
    if (!user?.id) throw new ForbiddenException('Unauthenticated');

    // SUPER_ADMIN has unrestricted access to all endpoints
    if (user.role === 'SUPER_ADMIN') return true;

    const requiredRoles = this.reflector.getAllAndOverride<PrismaRole[]>(ROLES_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!requiredRoles || requiredRoles.length === 0) return true;

    // SUPER_ADMIN is a property of the user, checked above. No membership can
    // stand in for it, so it is dropped before any scope is looked at. Without
    // this, a route that needs only SUPER_ADMIN could be satisfied by naming a
    // workspace of the caller's own in the query string.
    const scopedRoles = requiredRoles.filter((r) => r !== 'SUPER_ADMIN');
    if (scopedRoles.length === 0) {
      throw new ForbiddenException('Insufficient privileges for this global action');
    }

    rejectAmbiguousScopeIds(req);

    const scopeMeta = this.reflector.getAllAndOverride<{
      type: ScopeType;
      idParam: string;
    }>(SCOPE_KEY, [ctx.getHandler(), ctx.getClass()]);
    // SECURITY: the scope id that authorization is checked against must come
    // from the addressed resource (the URL path), not from the request body.
    // Precedence is path params, then query, then body, so a body field can
    // never override a path-addressed scope. Without this ordering a caller
    // could send the id of a scope they control in the body while the handler
    // acts on the scope named in the path, and be authorized against the wrong
    // scope (a cross-tenant privilege escalation). Body is kept only as a
    // fallback for routes that legitimately carry the scope id in the body and
    // have no path param for it (for example creating a workspace in an
    // organization), where the guard and the handler read the same body field
    // and therefore agree on the target.
    const scopeSource = {
      ...(req.body ?? {}),
      ...(req.query ?? {}),
      ...(req.params ?? {}),
    };
    const { type, idParam } = scopeMeta ?? inferScope(req);

    if (!type) {
      // If no scope is defined, check if the user meets any of the required global roles
      const ok = scopedRoles.some((r) => ROLE_RANK[user.role as string] >= ROLE_RANK[r]);
      if (ok) return true;

      throw new ForbiddenException('Insufficient privileges for this global action');
    }

    const scopeId = scopeSource[idParam];
    if (!scopeId) throw new ForbiddenException('Scope id missing');
    if (typeof scopeId !== 'string') throw new ForbiddenException('Invalid scope id');

    let resolvedScopeId = scopeId;
    let projectVisibility: string | undefined;
    if (type === 'PROJECT' && idParam === 'slug') {
      const project = await this.prisma.project.findUnique({
        where: { slug: scopeId },
        select: { id: true, visibility: true },
      });
      if (!project) throw new NotFoundException('Project not found');
      resolvedScopeId = project.id;
      projectVisibility = project.visibility;
    }
    if (type === 'ORGANIZATION' && idParam === 'slug') {
      const organization = await this.prisma.organization.findUnique({
        where: { slug: scopeId },
        select: { id: true },
      });
      if (!organization) throw new NotFoundException('Organization not found');
      resolvedScopeId = organization.id;
    }

    // A PUBLIC project grants READ-ONLY access, and only enough to satisfy a
    // VIEWER-level requirement. This replaces an unconditional "return true"
    // that ignored both the HTTP method and the required role, which would have
    // granted writes on a public project to any authenticated user. A public
    // project can still have members with a real role; they are resolved below.
    if (projectVisibility === 'PUBLIC') {
      const method = String(req.method ?? 'GET').toUpperCase();
      const isReadOnly = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
      const viewerSatisfies = scopedRoles.some((r) => ROLE_RANK['VIEWER'] >= ROLE_RANK[r]);
      if (isReadOnly && viewerSatisfies) return true;
    }

    const memberRole = await this.getMemberRole(type, user.id, resolvedScopeId);
    if (!memberRole) throw new ForbiddenException('Not a member of this scope');
    const ok = scopedRoles.some((r) => ROLE_RANK[memberRole] >= ROLE_RANK[r]);
    if (!ok) throw new ForbiddenException('Insufficient role');

    return true;
  }

  private async getMemberRole(type: ScopeType, userId: string, scopeId: string) {
    switch (type) {
      case 'ORGANIZATION': {
        const uuidRegex =
          /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
        if (!uuidRegex.test(userId) || !uuidRegex.test(scopeId)) {
          return null;
        }
        const m = await this.prisma.organizationMember.findUnique({
          where: { userId_organizationId: { userId, organizationId: scopeId } },
          select: { role: true },
        });
        return m?.role ?? null;
      }
      case 'WORKSPACE': {
        const m = await this.prisma.workspaceMember.findUnique({
          where: { userId_workspaceId: { userId, workspaceId: scopeId } },
          select: { role: true },
        });
        return m?.role ?? null;
      }
      case 'PROJECT': {
        const m = await this.prisma.projectMember.findUnique({
          where: { userId_projectId: { userId, projectId: scopeId } },
          select: { role: true },
        });
        if (m) return m.role;
        const project = await this.prisma.project.findUnique({
          where: { id: scopeId },
          select: { visibility: true, workspaceId: true },
        });
        if (project?.visibility === 'INTERNAL') {
          const ws = await this.prisma.workspaceMember.findUnique({
            where: { userId_workspaceId: { userId, workspaceId: project.workspaceId } },
            select: { role: true },
          });
          return ws?.role ?? null;
        }
        return null;
      }
      default:
        return null;
    }
  }
}

type ScopeCarrier = {
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
};

type GuardedRequest = ScopeCarrier & {
  method?: string;
  user?: { id?: string; role?: string };
};

const SCOPE_IDS = ['organizationId', 'workspaceId', 'projectId'] as const;

/**
 * The guard reads one copy of a scope id and the handler reads another. If the
 * two may differ, the caller picks which scope is checked and which is acted
 * on, so a request that names the same scope twice has to agree with itself.
 */
function rejectAmbiguousScopeIds(req: ScopeCarrier): void {
  for (const key of SCOPE_IDS) {
    const values = [req.params?.[key], req.query?.[key], req.body?.[key]].filter(
      (v) => v !== undefined && v !== null && v !== '',
    );
    if (values.some((v) => typeof v !== 'string') || new Set(values).size > 1) {
      throw new ForbiddenException('Conflicting scope ids');
    }
  }
}

/**
 * Work out the scope for a route that does not declare one. The path is
 * exhausted before the query, and the query before the body: the path names the
 * resource being acted on, and an id elsewhere in the request must never be
 * preferred over it just because it is of a broader kind.
 */
function inferScope(req: ScopeCarrier): { type: ScopeType | undefined; idParam: string } {
  for (const source of [req.params, req.query, req.body]) {
    if (!source) continue;
    if (source.organizationId) return { type: 'ORGANIZATION', idParam: 'organizationId' };
    if (source.workspaceId) return { type: 'WORKSPACE', idParam: 'workspaceId' };
    if (source.projectId) return { type: 'PROJECT', idParam: 'projectId' };
    if (source.slug) return { type: 'PROJECT', idParam: 'slug' };
  }
  return { type: undefined, idParam: '' };
}
