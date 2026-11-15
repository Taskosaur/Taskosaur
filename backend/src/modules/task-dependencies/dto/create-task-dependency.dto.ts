import { IsNotEmpty, IsEnum, IsOptional, IsUUID, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { DependencyType } from '@prisma/client';

export class CreateTaskDependencyDto {
  @ApiProperty({
    description: 'Type of dependency relationship',
    enum: DependencyType,
    example: DependencyType.BLOCKS,
    default: DependencyType.BLOCKS,
  })
  @IsEnum(DependencyType)
  @IsOptional()
  type?: DependencyType;

  @ApiProperty({
    description: 'ID of the task that depends on another task',
    example: '123e4567-e89b-12d3-a456-426614174000',
    format: 'uuid',
  })
  @IsString()
  @IsNotEmpty()
  dependentTaskId: string;

  @ApiProperty({
    description: 'ID of the task that blocks the dependent task',
    example: '123e4567-e89b-12d3-a456-426614174001',
    format: 'uuid',
  })
  @IsString()
  @IsNotEmpty()
  blockingTaskId: string;

  /**
   * Ignored. Attribution is taken from the authenticated caller, because this
   * field let the creator of a dependency be set to anyone. Still accepted so
   * that existing clients which send it keep working.
   */
  @ApiProperty({
    description: 'Deprecated and ignored. The dependency is attributed to the authenticated user.',
    example: '123e4567-e89b-12d3-a456-426614174002',
    format: 'uuid',
    required: false,
    deprecated: true,
  })
  @IsUUID()
  @IsOptional()
  createdBy?: string;
}

export class BulkCreateDependenciesDto {
  @ApiProperty({
    description: 'Array of task dependencies to create',
    type: [CreateTaskDependencyDto],
    example: [
      {
        type: DependencyType.BLOCKS,
        dependentTaskId: '123e4567-e89b-12d3-a456-426614174000',
        blockingTaskId: '123e4567-e89b-12d3-a456-426614174001',
        createdBy: '123e4567-e89b-12d3-a456-426614174002',
      },
    ],
  })
  @IsNotEmpty()
  dependencies: CreateTaskDependencyDto[];
}
