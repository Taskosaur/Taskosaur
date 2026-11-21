import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiParam,
  ApiQuery,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../../common/decorator/roles.decorator';
import { Scope } from '../../../common/decorator/scope.decorator';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { ProjectInboxService } from '../services/project-inbox.service';
import { EmailSyncService } from '../services/email-sync.service';
import { EmailReplyService } from '../services/email-reply.service';
import {
  CreateInboxDto,
  UpdateInboxDto,
  SetupEmailDto,
  MessageFiltersDto,
  CreateRuleDto,
} from '../dto';
import { EmailSyncQueueService } from '../services/email-sync-queue.service';

/**
 * Every route here used to be reachable by any authenticated user.
 *
 * The controller carried JwtAuthGuard alone, which authenticates without
 * authorizing, and no handler checked the caller against the project in the
 * path. So a user who belonged to no part of the project could read its
 * inbound email, overwrite the IMAP and SMTP accounts it syncs from, and turn
 * the victim's messages into tasks inside their project, while the same user
 * got 403 from that project's tasks, sprints, labels and comments.
 *
 * RolesGuard reads @Scope and @Roles from the class as well as the handler, so
 * project membership is required once here. MEMBER is the floor for reading
 * mail and acting on a message; routes that change what the inbox connects to
 * raise it to MANAGER.
 *
 * Membership is necessary but not sufficient: several handlers take a message,
 * rule or account id that is independent of the path, so the service also
 * confirms each of those belongs to this project. Otherwise a member of their
 * own project could pass their projectId with someone else's messageId.
 */
@ApiTags('Project Inbox')
@Controller('projects/:projectId/inbox')
@UseGuards(JwtAuthGuard, RolesGuard)
@Scope('PROJECT', 'projectId')
@Roles(Role.MEMBER)
@ApiBearerAuth('JWT-auth')
export class ProjectInboxController {
  constructor(
    private inboxService: ProjectInboxService,
    private emailSync: EmailSyncService,
    private emailReply: EmailReplyService,
    private emailSyncQueue: EmailSyncQueueService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create inbox for project' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiResponse({ status: HttpStatus.CREATED, description: 'Inbox created successfully' })
  @Roles(Role.MANAGER)
  async createInbox(@Param('projectId') projectId: string, @Body() dto: CreateInboxDto) {
    return this.inboxService.createInbox(projectId, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Get inbox configuration' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Inbox configuration retrieved',
  })
  async getInbox(@Param('projectId') projectId: string) {
    return this.inboxService.getInbox(projectId);
  }

  @Put()
  @ApiOperation({ summary: 'Update inbox configuration' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiResponse({ status: HttpStatus.OK, description: 'Inbox updated successfully' })
  @Roles(Role.MANAGER)
  async updateInbox(@Param('projectId') projectId: string, @Body() dto: UpdateInboxDto) {
    return this.inboxService.updateInbox(projectId, dto);
  }

  @Put('email-account')
  @ApiOperation({ summary: 'Setup or update email account' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiResponse({ status: HttpStatus.OK, description: 'Email account configured successfully' })
  @Roles(Role.MANAGER)
  async setupEmailAccount(@Param('projectId') projectId: string, @Body() dto: SetupEmailDto) {
    return this.inboxService.setupEmailAccount(projectId, dto);
  }

  @Post('sync')
  @ApiOperation({ summary: 'Manually trigger email sync' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiResponse({ status: HttpStatus.OK, description: 'Email sync job queued successfully' })
  async syncInbox(@Param('projectId') projectId: string, @CurrentUser() user: any) {
    const jobId = await this.emailSyncQueue.addManualSyncJob(
      projectId,
      user?.id as string | undefined,
    );

    return {
      message: 'Email sync job queued successfully',
      jobId,
      status: 'queued',
    };
  }

  @Get('messages')
  @ApiOperation({ summary: 'Get inbox messages' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiQuery({ name: 'status', required: false, description: 'Filter by message status' })
  @ApiQuery({ name: 'includeSpam', required: false, description: 'Include spam messages' })
  @ApiQuery({ name: 'fromEmail', required: false, description: 'Filter by sender email' })
  @ApiQuery({ name: 'search', required: false, description: 'Search in subject and content' })
  @ApiResponse({ status: HttpStatus.OK, description: 'Messages retrieved successfully' })
  async getMessages(@Param('projectId') projectId: string, @Query() filters: MessageFiltersDto) {
    return this.inboxService.getInboxMessages(projectId, filters);
  }

  @Get('messages/:messageId')
  @ApiOperation({ summary: 'Get specific inbox message' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'messageId', description: 'Message ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Message retrieved successfully',
  })
  async getMessage(@Param('projectId') projectId: string, @Param('messageId') messageId: string) {
    return this.inboxService.getInboxMessage(messageId, projectId);
  }

  @Post('messages/:messageId/convert')
  @ApiOperation({ summary: 'Convert message to task' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'messageId', description: 'Message ID' })
  @ApiResponse({ status: HttpStatus.OK, description: 'Message converted to task successfully' })
  async convertToTask(
    @Param('projectId') projectId: string,
    @Param('messageId') messageId: string,
    @CurrentUser() user: any,
  ) {
    return this.inboxService.convertToTask(messageId, user.id as string, projectId);
  }

  @Post('messages/:messageId/ignore')
  @ApiOperation({ summary: 'Mark message as ignored' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'messageId', description: 'Message ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Message marked as ignored',
  })
  ignoreMessage(@Param('projectId') projectId: string, @Param('messageId') messageId: string) {
    return this.inboxService.updateMessageStatus(messageId, 'IGNORED', projectId);
  }

  @Get('rules')
  @ApiOperation({ summary: 'Get inbox rules' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Rules retrieved successfully',
  })
  async getRules(@Param('projectId') projectId: string) {
    return this.inboxService.getInboxRules(projectId);
  }

  @Post('rules')
  @ApiOperation({ summary: 'Create inbox rule' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiResponse({ status: HttpStatus.CREATED, description: 'Rule created successfully' })
  @Roles(Role.MANAGER)
  async createRule(@Param('projectId') projectId: string, @Body() dto: CreateRuleDto) {
    return this.inboxService.createRule(projectId, dto);
  }

  @Put('rules/:ruleId')
  @ApiOperation({ summary: 'Update inbox rule' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'ruleId', description: 'Rule ID' })
  @ApiResponse({ status: HttpStatus.OK, description: 'Rule updated successfully' })
  @Roles(Role.MANAGER)
  updateRule(
    @Param('projectId') projectId: string,
    @Param('ruleId') ruleId: string,
    @Body() dto: CreateRuleDto,
  ) {
    return this.inboxService.updateRule(ruleId, dto, projectId);
  }

  @Delete('rules/:ruleId')
  @ApiOperation({ summary: 'Delete inbox rule' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'ruleId', description: 'Rule ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Rule deleted successfully',
  })
  @Roles(Role.MANAGER)
  async deleteRule(@Param('projectId') projectId: string, @Param('ruleId') ruleId: string) {
    await this.inboxService.deleteRule(ruleId, projectId);
    return { message: 'Rule deleted successfully' };
  }

  @Post('test-email/:accountId')
  @ApiOperation({ summary: 'Test email configuration' })
  @ApiParam({ name: 'projectId', description: 'Project ID' })
  @ApiParam({ name: 'accountId', description: 'Email Account ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Email configuration test result',
  })
  @Roles(Role.MANAGER)
  async testEmailConfiguration(
    @Param('projectId') projectId: string,
    @Param('accountId') accountId: string,
  ) {
    await this.inboxService.assertEmailAccountBelongsToProject(accountId, projectId);
    return this.emailReply.testEmailConfiguration(accountId);
  }
}
