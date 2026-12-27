import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { createAuditExtension } from './audit.middleware';

/**
 * Credential columns of a user. They are left out of every result, including
 * `include: { user: true }`, so a query that forgets to narrow its columns
 * cannot hand them out. The few places that compare one ask for it by name, with
 * `select` or `omit: { password: false }`. The generated types still list these
 * fields; at runtime they are absent.
 */
const USER_CREDENTIALS = {
  password: true,
  refreshToken: true,
  resetToken: true,
  resetTokenExpiry: true,
} as const;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({ omit: { user: USER_CREDENTIALS } });
    return this.$extends(createAuditExtension()) as this;
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
