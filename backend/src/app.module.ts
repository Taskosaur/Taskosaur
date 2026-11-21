import { Module, MiddlewareConsumer, NestModule } from '@nestjs/common';
import helmet from 'helmet';
import { ConfigModule } from '@nestjs/config';
import { RouterModule } from '@nestjs/core';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import appConfig from './config/configuration';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './modules/auth/auth.module';
import { JwtAuthGuard } from './modules/auth/guards/jwt-auth.guard';
import { UsersModule } from './modules/users/users.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { WorkspacesModule } from './modules/workspaces/workspaces.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { TasksModule } from './modules/tasks/tasks.module';
import { WorkflowsModule } from './modules/workflows/workflows.module';
import { TaskStatusesModule } from './modules/task-statuses/task-statuses.module';
import { SprintsModule } from './modules/sprints/sprints.module';
import { LabelsModule } from './modules/labels/labels.module';
import { TaskCommentsModule } from './modules/task-comments/task-comments.module';
import { TimeEntriesModule } from './modules/time-entries/time-entries.module';
import { OrganizationMembersModule } from './modules/organization-members/organization-members.module';
import { WorkspaceMembersModule } from './modules/workspace-members/workspace-members.module';
import { ProjectMembersModule } from './modules/project-members/project-members.module';
import { TaskWatchersModule } from './modules/task-watchers/task-watchers.module';
import { TaskAttachmentsModule } from './modules/task-attachments/task-attachments.module';
import { TaskDependenciesModule } from './modules/task-dependencies/task-dependencies.module';
import { GatewayModule } from './gateway/gateway.module';
import { SearchModule } from './modules/search/search.module';
import { AutomationModule } from './modules/automation/automation.module';
import { GanttModule } from './modules/gantt/gantt.module';
import { SeederModule } from './seeder/seeder.module';
import { ActivityLogModule } from './modules/activity-log/activity-log.module';
import { ActivityNotificationInterceptor } from './common/interceptor/activity-notification.interceptor';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { S3Module } from './modules/storage/s3.module';
import { InvitationsModule } from './modules/invitations/invitations.module';
import { TaskLabelsModule } from './modules/task-label/task-labels.module';
import { SettingsModule } from './modules/settings/settings.module';
import { AiChatModule } from './modules/ai-chat/ai-chat.module';
import { InboxModule } from './modules/inbox/inbox.module';
import { EmailModule } from './modules/email/email.module';
import { QueueModule } from './modules/queue/queue.module';
import { EditorImagesModule } from './modules/editor-images/editor-images.module';
import { TaskRanksModule } from './modules/task-ranks/task-ranks.module';

import { PublicModule } from './modules/public/public.module';
import { HealthModule } from './modules/health/health.module';
import { AdminModule } from './modules/admin/admin.module';
import { TrelloSyncModule } from './modules/trello-sync/trello-sync.module';
import { JiraSyncModule } from './modules/jira-sync/jira-sync.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [appConfig],
      cache: true,
      envFilePath: ['../.env', '.env'],
    }),
    RouterModule.register([
      {
        path: 'api',
        children: [
          TrelloSyncModule,
          JiraSyncModule,
          AuthModule,
          UsersModule,
          OrganizationsModule,
          WorkspacesModule,
          ProjectsModule,
          TasksModule,
          WorkflowsModule,
          TaskStatusesModule,
          SprintsModule,
          LabelsModule,
          TaskCommentsModule,
          TimeEntriesModule,
          OrganizationMembersModule,
          WorkspaceMembersModule,
          ProjectMembersModule,
          TaskWatchersModule,
          TaskAttachmentsModule,
          TaskDependenciesModule,
          SearchModule,
          AutomationModule,
          GanttModule,
          ActivityLogModule,
          NotificationsModule,
          S3Module,
          InvitationsModule,
          TaskLabelsModule,
          SettingsModule,
          AiChatModule,
          InboxModule,
          PublicModule,
          HealthModule,
          QueueModule,
          EditorImagesModule,
          TaskRanksModule,
          AdminModule,
        ],
      },
    ]),
    PrismaModule,
    AuthModule,
    UsersModule,
    OrganizationsModule,
    WorkspacesModule,
    ProjectsModule,
    TasksModule,
    WorkflowsModule,
    TaskStatusesModule,
    SprintsModule,
    LabelsModule,
    TaskCommentsModule,
    TimeEntriesModule,
    OrganizationMembersModule,
    WorkspaceMembersModule,
    ProjectMembersModule,
    TaskWatchersModule,
    TaskAttachmentsModule,
    TaskDependenciesModule,
    GatewayModule,
    SearchModule,
    AutomationModule,
    GanttModule,
    SeederModule,
    ActivityLogModule,
    NotificationsModule,
    S3Module,
    InvitationsModule,
    TaskLabelsModule,
    SettingsModule,
    AiChatModule,
    InboxModule,
    PublicModule,
    HealthModule,
    EmailModule,
    QueueModule,
    EditorImagesModule,
    TaskRanksModule,
    AdminModule,
    TrelloSyncModule,
    JiraSyncModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: ActivityNotificationInterceptor,
    },
  ],
})
export class AppModule implements NestModule {
  /**
   * Security headers for every route.
   *
   * helmet was already a dependency but had never been wired up, which is part
   * of why an uploaded file could be sniffed into HTML and run on this origin.
   * It lives here rather than in main.ts so that it applies on any entrypoint
   * and is covered by the e2e suite, which builds the app from this module and
   * never runs bootstrap.
   *
   * noSniff is the one that closes that hole and is on by default. CSP stays
   * off: this same process serves the Next.js export, which needs inline
   * styles and scripts, so switching it on blind would break the UI. It is
   * worth adding later with a policy written for that bundle. The resource
   * policy is widened to cross-origin because in development the SPA runs on
   * port 3001 and loads avatars from the API on port 3000.
   */
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(
        helmet({
          contentSecurityPolicy: false,
          crossOriginEmbedderPolicy: false,
          crossOriginResourcePolicy: { policy: 'cross-origin' },
        }),
      )
      .forRoutes('*');
  }
}
