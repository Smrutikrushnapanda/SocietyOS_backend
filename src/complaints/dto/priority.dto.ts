import { IsNotEmpty, IsString, IsOptional, IsInt, Min, IsIn, Matches } from 'class-validator';

export class CreatePriorityConfigDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^[A-Za-z0-9_]{1,20}$/)
  priority: string;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsInt()
  @IsOptional()
  @Min(1)
  order_severity?: number;

  @IsInt()
  @Min(1)
  response_deadline_minutes: number;

  @IsInt()
  @Min(1)
  resolution_deadline_minutes: number;

  @IsInt()
  @Min(1)
  escalation_window_minutes: number;

  @IsString()
  @IsOptional()
  escalation_recipient?: string;

  @IsString()
  @IsOptional()
  @IsIn(['Active', 'Inactive'])
  status?: string;
}

export class UpdatePriorityConfigDto {
  @IsString()
  @IsOptional()
  name?: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsInt()
  @IsOptional()
  @Min(1)
  order_severity?: number;

  @IsInt()
  @IsOptional()
  @Min(1)
  response_deadline_minutes?: number;

  @IsInt()
  @IsOptional()
  @Min(1)
  resolution_deadline_minutes?: number;

  @IsInt()
  @IsOptional()
  @Min(1)
  escalation_window_minutes?: number;

  @IsString()
  @IsOptional()
  escalation_recipient?: string;

  @IsString()
  @IsOptional()
  @IsIn(['Active', 'Inactive'])
  status?: string;
}
