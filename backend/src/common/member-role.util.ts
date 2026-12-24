import { BadRequestException } from '@nestjs/common';
import { Role } from '@prisma/client';

/**
 * SUPER_ADMIN describes a user of the whole installation. It has no meaning as
 * a role inside one organization, workspace or project, and because it outranks
 * OWNER in every rank comparison, a membership row carrying it would let its
 * holder pass checks that no scoped role is meant to satisfy.
 *
 * Call this before any other branch looks at the requested role: the checks for
 * OWNER compare by equality, so they do not notice something above it.
 */
export function assertAssignableMemberRole(role: unknown): void {
  if (role === undefined || role === null) return;
  if (role === Role.SUPER_ADMIN || !Object.values(Role).includes(role as Role)) {
    throw new BadRequestException('Invalid member role');
  }
}

/**
 * An update names one membership by its id. The person and the container it
 * joins are what that row is, not fields of it, and the permission check is made
 * against the container it is in now. Accepting a different one would move the
 * membership into a place the caller was never checked against.
 */
export function assertMembershipIdentityUnchanged<T extends object>(
  member: T,
  dto: object,
  fields: (keyof T & string)[],
): void {
  for (const field of fields) {
    const requested = (dto as Record<string, unknown>)[field];
    if (requested !== undefined && requested !== member[field]) {
      throw new BadRequestException(`${field} of an existing membership cannot be changed`);
    }
  }
}
