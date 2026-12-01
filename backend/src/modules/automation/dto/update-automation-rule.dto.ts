import { OmitType, PartialType } from '@nestjs/swagger';
import { CreateAutomationRuleDto } from './create-automation-rule.dto';

/**
 * The controller used to type the body as Partial<CreateAutomationRuleDto>.
 * That is erased at runtime, so the global ValidationPipe saw a plain Object
 * and validated nothing: any column, including createdBy and executionCount,
 * reached prisma.update. A real class restores validation and the whitelist.
 */
export class UpdateAutomationRuleDto extends PartialType(
  OmitType(CreateAutomationRuleDto, ['createdBy'] as const),
) {}
