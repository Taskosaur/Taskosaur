import { Module } from '@nestjs/common';
import { TaskCommentsService } from './task-comments.service';
import { TaskCommentsController } from './task-comments.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { AccessControlService } from '../../common/access-control.utils';
import { EmailReplyService } from '../inbox/services/email-reply.service';
import { CryptoService } from 'src/common/crypto.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { UsersModule } from '../users/users.module';
import { EmailModule } from '../email/email.module';

@Module({
  imports: [PrismaModule, NotificationsModule, UsersModule, EmailModule],
  controllers: [TaskCommentsController],
  providers: [TaskCommentsService, EmailReplyService, CryptoService, AccessControlService],
  exports: [TaskCommentsService],
})
export class TaskCommentsModule {}
