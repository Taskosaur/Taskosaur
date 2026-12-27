import { Module } from '@nestjs/common';
import { TaskLabelsService } from './task-labels.service';
import { TaskLabelsController } from './task-labels.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { AccessControlService } from '../../common/access-control.utils';

@Module({
  imports: [PrismaModule],
  controllers: [TaskLabelsController],
  providers: [TaskLabelsService, AccessControlService],
  exports: [TaskLabelsService],
})
export class TaskLabelsModule {}
