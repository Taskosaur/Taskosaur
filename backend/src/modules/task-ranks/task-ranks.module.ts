import { Module } from '@nestjs/common';
import { TaskRanksService } from './task-ranks.service';
import { TaskRanksController } from './task-ranks.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AccessControlService } from 'src/common/access-control.utils';

@Module({
  imports: [PrismaModule],
  controllers: [TaskRanksController],
  providers: [TaskRanksService, AccessControlService],
  exports: [TaskRanksService],
})
export class TaskRanksModule {}
