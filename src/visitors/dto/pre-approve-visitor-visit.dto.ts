import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsDateString,
  IsUUID,
  IsBoolean,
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
