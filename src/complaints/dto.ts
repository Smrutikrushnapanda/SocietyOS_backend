import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Matches,
} from 'class-validator';

export enum ComplaintCategory {
  MAINTENANCE = 'MAINTENANCE',
  FACILITY = 'FACILITY',
  AMENITY = 'AMENITY',
  SAFETY = 'SAFETY',
  OTHER = 'OTHER',
}

export class CreateComplaintDto {
  @IsOptional()
  @IsUUID()
  resident_id?: string;

  @IsOptional()
  @IsUUID()
  flat_id?: string;

  @IsEnum(ComplaintCategory)
  @IsNotEmpty()
  category: ComplaintCategory;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  subject: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  description: string;

  @IsOptional()
  @IsUUID()
  assigned_to?: string;

  @IsOptional()
  @Matches(/^[A-Z0-9_]{1,20}$/)
  priority?: string;
}

export class UpdateComplaintDto {
  @IsOptional()
  @IsEnum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'REJECTED'])
  status?: string;

  @IsOptional()
  @Matches(/^[A-Z0-9_]{1,20}$/)
  priority?: string;

  @IsOptional()
  @IsUUID()
  assigned_to?: string;
}
