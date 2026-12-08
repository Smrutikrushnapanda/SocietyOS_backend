import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsDateString,
  IsUUID,
  IsBoolean,
  MaxLength,
} from 'class-validator';

export class PreApproveVisitorVisitDto {
  @IsBoolean()
  @IsOptional()
  send_whatsapp?: boolean;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsNotEmpty()
  mobile: string;

  @IsString()
  @IsOptional()
  visit_purpose?: string;

  @IsString()
  @IsOptional()
  @MaxLength(24)
  vehicle_plate?: string | null;

  @IsDateString()
  @IsOptional()
  expected_entry_time?: string;

  @IsDateString()
  @IsOptional()
  validity_end?: string;

  @IsUUID()
  @IsOptional()
  visitor_id?: string;
}
