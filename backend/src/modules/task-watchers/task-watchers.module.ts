import { Module } from '@nestjs/common';
import { TaskWatchersService } from './task-watchers.service';
import { TaskWatchersController } from './task-watchers.controller';
import { AccessControlService } from '../../common/access-control.utils';
import { PrismaModule } from '../../prisma/prisma.module';

@Module({
  imports: [PrismaModule],
  controllers: [TaskWatchersController],
  providers: [TaskWatchersService, AccessControlService],
  exports: [TaskWatchersService],
})
export class TaskWatchersModule {}
