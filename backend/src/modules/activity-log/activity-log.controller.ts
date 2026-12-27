// src/modules/activity-log/activity-log.controller.ts
import {
  Controller,
  Get,
  Param,
  Query,
  ParseUUIDPipe,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../../common/decorator/roles.decorator';
import { Scope } from '../../common/decorator/scope.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Role } from '@prisma/client';
import { ActivityLogService } from './activity-log.service';

/**
 * These routes used to authenticate and stop there, so any registered user who
 * supplied an organization or task id read that tenant's activity: task titles,
 * the description text held in the old and new values of an edit, comment
 * content, and the names and emails of the people involved. The same caller was
 * refused by every other controller holding the same data.
 *
 * The organization routes carry the scope guard the rest of the API uses. The
 * task route cannot: RolesGuard resolves ORGANIZATION, WORKSPACE and PROJECT
 * scopes and a task is none of those, and leaving a bare @Roles on it would
 * fall through to a global-role comparison that any MEMBER satisfies. It is
 * checked in the service instead, against the task itself.
 *
 * VIEWER is the floor: reading activity is open to any member of the tenant.
 */
@ApiTags('Activity Logs')
@ApiBearerAuth('JWT-auth')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('activity-logs')
export class ActivityLogController {
  constructor(private readonly activityLogService: ActivityLogService) {}

  @Get('organization/:organizationId/recent')
  @Scope('ORGANIZATION', 'organizationId')
  @Roles(Role.VIEWER)
  @ApiOperation({
    summary: 'Get recent activity for organization',
    description: 'Retrieves paginated recent activities for a specific organization',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: 'Number of activities per page (max 50)',
    example: 10,
  })
  @ApiQuery({
    name: 'page',
    required: false,
    description: 'Page number (starts from 1)',
    example: 1,
  })
  @ApiQuery({
    name: 'entityType',
    required: false,
    description: 'Filter by entity type (Task, Project, Workspace)',
    example: 'Task',
  })
  @ApiQuery({
    name: 'userId',
    required: false,
    description: 'Filter by user who performed the activity',
  })
  async getOrganizationRecentActivity(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @CurrentUser() user: { id: string },
    @Query('limit') limit: string = '10',
    @Query('page') page: string = '1',
    @Query('entityType') entityType?: string,
    @Query('userId') userId?: string,
  ) {
    // Validate and sanitize query parameters
    const limitNum = parseInt(limit, 10);
    const pageNum = parseInt(page, 10);

    if (isNaN(limitNum) || limitNum < 1) {
      throw new BadRequestException('Limit must be a positive number');
    }

    if (isNaN(pageNum) || pageNum < 1) {
      throw new BadRequestException('Page must be a positive number');
    }

    const validatedLimit = Math.min(Math.max(1, limitNum), 50); // Max 50 items per page
    const validatedPage = Math.max(1, pageNum);

    // Build filters object
    const filters: any = {};
    if (entityType) {
      // Validate entityType if needed
      const validEntityTypes = ['Task', 'Project', 'Workspace', 'Organization', 'User'];
      if (!validEntityTypes.includes(entityType)) {
        throw new BadRequestException(
          `Invalid entity type. Must be one of: ${validEntityTypes.join(', ')}`,
        );
      }
      filters.entityType = entityType;
    }

    if (userId) {
      filters.userId = userId;
    }

    return this.activityLogService.getRecentActivityByOrganizationComprehensive(
      organizationId,
      validatedLimit,
      validatedPage,
      filters as { entityType?: string; userId?: string; startDate?: Date; endDate?: Date },
      user.id,
    );
  }

  @Get('organization/:organizationId/stats')
  @Scope('ORGANIZATION', 'organizationId')
  @Roles(Role.VIEWER)
  @ApiOperation({
    summary: 'Get activity statistics for organization',
    description: 'Get activity counts by type, user, and date range',
  })
  async getOrganizationActivityStats(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Query('days') days: string = '30',
  ) {
    const daysNum = parseInt(days, 10) || 30;
    const validatedDays = Math.min(Math.max(1, daysNum), 365); // Max 1 year

    return this.activityLogService.getOrganizationActivityStats(organizationId, validatedDays);
  }

  @Get('task/:taskId/activities')
  @ApiOperation({
    summary: 'Get task activities',
    description: 'Get activity logs for a specific task with pagination',
  })
  async getTaskActivities(
    @Param('taskId') taskId: string,
    @CurrentUser() user: { id: string },
    @Query('limit') limit: string = '50',
    @Query('page') page: string = '1',
  ) {
    const limitNum = parseInt(limit, 10) || 50;
    const pageNum = parseInt(page, 10) || 1;

    const validatedLimit = Math.min(Math.max(1, limitNum), 50);
    const validatedPage = Math.max(1, pageNum);

    return this.activityLogService.getTaskActivities(
      taskId,
      validatedPage,
      validatedLimit,
      user.id,
    );
  }
}
