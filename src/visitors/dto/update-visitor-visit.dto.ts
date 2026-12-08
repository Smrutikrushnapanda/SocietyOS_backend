import { IsString, IsEnum, IsOptional, IsDateString, IsBoolean, Matches, MaxLength } from 'class-validator';
import { VisitorStatus } from '../enum/visitor-status.enum';

export class UpdateVisitorVisitDto {
  @IsString()
  @IsOptional()
  @MaxLength(45)
  @Matches(/^(SOC-PASS-)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  pass_token?: string;

  @IsEnum(VisitorStatus)
  @IsOptional()
  visit_status?: VisitorStatus;

  @IsString()
  @IsOptional()
  visit_purpose?: string;

  @IsDateString()
  @IsOptional()
  expected_entry_time?: string | Date;

  @IsString()
  @IsOptional()
  @MaxLength(24)
  vehicle_plate?: string | null;

  @IsBoolean()
  @IsOptional()
  check_in?: boolean;

  @IsBoolean()
  @IsOptional()
  manual_verified?: boolean;

  @IsString()
  @IsOptional()
  organization_id?: string;
}
