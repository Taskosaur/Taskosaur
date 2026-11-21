// src/activity-log/activity-log.module.ts
import { Module } from '@nestjs/common';
import { ActivityLogService } from './activity-log.service';
import { PrismaModule } from 'src/prisma/prisma.module';
import { ActivityLogController } from './activity-log.controller';
import { AccessControlService } from 'src/common/access-control.utils';

@Module({
  imports: [PrismaModule],
  controllers: [ActivityLogController],
  providers: [ActivityLogService, AccessControlService],
  exports: [ActivityLogService],
})
export class ActivityLogModule {}
