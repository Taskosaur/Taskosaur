import { Module } from '@nestjs/common';
import { TaskDependenciesService } from './task-dependencies.service';
import { TaskDependenciesController } from './task-dependencies.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { AccessControlService } from '../../common/access-control.utils';

@Module({
  imports: [PrismaModule],
  controllers: [TaskDependenciesController],
  providers: [TaskDependenciesService, AccessControlService],
  exports: [TaskDependenciesService],
})
export class TaskDependenciesModule {}
