import { Module } from '@nestjs/common';
import { GanttService } from './gantt.service';
import { GanttController } from './gantt.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { AccessControlService } from '../../common/access-control.utils';

@Module({
  imports: [PrismaModule],
  controllers: [GanttController],
  providers: [GanttService, AccessControlService],
  exports: [GanttService],
})
export class GanttModule {}
