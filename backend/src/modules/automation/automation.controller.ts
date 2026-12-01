import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiParam,
  ApiQuery,
  ApiBody,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { AutomationService } from './automation.service';
import { CreateAutomationRuleDto } from './dto/create-automation-rule.dto';
import { UpdateAutomationRuleDto } from './dto/update-automation-rule.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

/**
 * Authorization for these routes lives in AutomationService, not in
 * RolesGuard: most of them address a rule by id, and a rule is not a scope the
 * guard can resolve. A bare @Roles here would fall through to a global-role
 * comparison that any MEMBER satisfies.
 */
@ApiTags('Automation')
@ApiBearerAuth('JWT-auth')
@UseGuards(JwtAuthGuard)
@Controller('automation')
export class AutomationController {
  constructor(private readonly automationService: AutomationService) {}

  @Post('rules')
  @ApiOperation({ summary: 'Create a new automation rule' })
  @ApiBody({ type: CreateAutomationRuleDto })
  @ApiResponse({
    status: 201,
    description: 'Automation rule created successfully',
  })
  @ApiResponse({ status: 400, description: 'Invalid rule configuration' })
  create(@Body() createAutomationRuleDto: CreateAutomationRuleDto, @CurrentUser() user: any) {
    return this.automationService.create(createAutomationRuleDto, user.id as string);
  }

  @Get('rules')
  @ApiOperation({ summary: 'Get all automation rules' })
  @ApiQuery({
    name: 'organizationId',
    required: false,
    description: 'Filter by organization',
  })
  @ApiQuery({
    name: 'workspaceId',
    required: false,
    description: 'Filter by workspace',
  })
  @ApiQuery({
    name: 'projectId',
    required: false,
    description: 'Filter by project',
  })
  @ApiResponse({ status: 200, description: 'List of automation rules' })
  findAll(
    @Query('organizationId') organizationId: string | undefined,
    @Query('workspaceId') workspaceId: string | undefined,
    @Query('projectId') projectId: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.automationService.findAll(
      user.id as string,
      organizationId,
      workspaceId,
      projectId,
    );
  }

  @Get('rules/:id')
  @ApiOperation({ summary: 'Get automation rule by ID' })
  @ApiParam({ name: 'id', description: 'Rule ID (UUID)' })
  @ApiResponse({
    status: 200,
    description: 'Automation rule details with execution history',
  })
  @ApiResponse({ status: 404, description: 'Rule not found' })
  findOne(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: any) {
    return this.automationService.findOne(id, user.id as string);
  }

  @Patch('rules/:id')
  @ApiOperation({ summary: 'Update automation rule' })
  @ApiParam({ name: 'id', description: 'Rule ID (UUID)' })
  @ApiBody({ type: UpdateAutomationRuleDto })
  @ApiResponse({ status: 200, description: 'Rule updated successfully' })
  @ApiResponse({ status: 404, description: 'Rule not found' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateData: UpdateAutomationRuleDto,
    @CurrentUser() user: any,
  ) {
    return this.automationService.update(id, updateData, user.id as string);
  }

  @Patch('rules/:id/toggle')
  @ApiOperation({ summary: 'Toggle rule active/inactive status' })
  @ApiParam({ name: 'id', description: 'Rule ID (UUID)' })
  @ApiResponse({ status: 200, description: 'Rule status toggled successfully' })
  @ApiResponse({ status: 404, description: 'Rule not found' })
  toggleStatus(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: any) {
    return this.automationService.toggleStatus(id, user.id as string);
  }

  @Delete('rules/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete automation rule' })
  @ApiParam({ name: 'id', description: 'Rule ID (UUID)' })
  @ApiResponse({ status: 204, description: 'Rule deleted successfully' })
  @ApiResponse({ status: 404, description: 'Rule not found' })
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: any) {
    return this.automationService.remove(id, user.id as string);
  }

  @Get('rules/:id/stats')
  @ApiOperation({ summary: 'Get rule execution statistics' })
  @ApiParam({ name: 'id', description: 'Rule ID (UUID)' })
  @ApiResponse({
    status: 200,
    description: 'Rule execution statistics',
    schema: {
      type: 'object',
      properties: {
        ruleId: { type: 'string' },
        ruleName: { type: 'string' },
        totalExecutions: { type: 'number' },
        successCount: { type: 'number' },
        failureCount: { type: 'number' },
        successRate: { type: 'number' },
        avgExecutionTime: { type: 'number' },
        lastExecuted: { type: 'string', format: 'date-time' },
      },
    },
  })
  getExecutionStats(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: any) {
    return this.automationService.getExecutionStats(id, user.id as string);
  }
}
