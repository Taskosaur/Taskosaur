import { Controller, Get, Param, Body, Patch } from '@nestjs/common';
import { TaskRanksService } from './task-ranks.service';
import { ReorderDto } from './dto/reorder.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

@Controller('task-ranks')
export class TaskRanksController {
  constructor(private readonly taskRanksService: TaskRanksService) {}

  // Authorized in the service: a task is not a scope RolesGuard resolves.
  @Patch(':taskId/reorder')
  reorder(
    @Param('taskId') taskId: string,
    @Body() reorderDto: ReorderDto,
    @CurrentUser() user: any,
  ) {
    return this.taskRanksService.reorder({ taskId, ...reorderDto }, user.id as string);
  }

  @Get('rebalance')
  rebalanceAll() {
    // This could be restricted to admins
    return { message: 'Rebalance utility would go here' };
  }
}
