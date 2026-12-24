import { config } from 'dotenv';
import { PrismaClient, Role, UserStatus } from '@prisma/client';

/**
 * Registration stays closed until an instance has its administrator, and the
 * suite may run against an empty database. Give it one. The account has no
 * password, so nothing can sign in to it.
 */
export default async function globalSetup(): Promise<void> {
  config({ path: ['../.env', '.env'] });
  const prisma = new PrismaClient();
  try {
    const admin = await prisma.user.findFirst({
      where: { role: Role.SUPER_ADMIN, deletedAt: null },
      select: { id: true },
    });
    if (!admin) {
      await prisma.user.create({
        data: {
          email: 'e2e-admin@example.com',
          username: 'e2e_admin',
          firstName: 'E2E',
          lastName: 'Admin',
          role: Role.SUPER_ADMIN,
          status: UserStatus.ACTIVE,
        },
      });
    }
  } finally {
    await prisma.$disconnect();
  }
}
