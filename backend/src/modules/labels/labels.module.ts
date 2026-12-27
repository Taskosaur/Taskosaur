import { Module } from '@nestjs/common';
import { LabelsService } from './labels.service';
import { LabelsController } from './labels.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { AccessControlService } from '../../common/access-control.utils';

@Module({
  imports: [PrismaModule],
  controllers: [LabelsController],
  providers: [LabelsService, AccessControlService],
  exports: [LabelsService],
})
export class LabelsModule {}
