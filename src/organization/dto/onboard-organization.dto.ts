import { IsEmail, IsIn, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { FEATURE_PLANS, type FeaturePlan } from '../feature-plan';
import type { ServicePlan } from '../service-validity';

export class OrganizationContactDto {
  @ValidateIf((_object, value) => value !== undefined) @IsIn(FEATURE_PLANS) featurePlan?: FeaturePlan;
  @IsString() @Length(1,255) name!: string;
  @IsString() @Length(1,2000) address!: string;
  @IsString() @Length(1,150) representativeName!: string;
  @IsIn(['PRESIDENT','SECRETARY']) representativeRole!: 'PRESIDENT'|'SECRETARY';
  @IsString() @MaxLength(24) representativeMobile!: string;
  @IsEmail() @MaxLength(255) representativeEmail!: string;
  @IsString() @Length(1,150) adminName!: string;
  @IsString() @MaxLength(24) adminMobile!: string;
}

export class EditOrganizationDto extends OrganizationContactDto {
  @IsOptional() @IsUUID() adminUserId?: string;
  @IsOptional() @IsString() @MinLength(8) @MaxLength(128) password?: string;
  // Omission preserves the current service dates. Sending a plan explicitly extends them.
  @IsOptional() @IsIn(['6_MONTHS','12_MONTHS','CUSTOM']) servicePlan?: ServicePlan;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) serviceEndDate?: string;
}

export class OnboardOrganizationDto extends OrganizationContactDto {
  @IsOptional() @IsString() @MinLength(8) @MaxLength(128) password?: string;
  @IsIn(['6_MONTHS','12_MONTHS','CUSTOM']) servicePlan!: ServicePlan;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) serviceEndDate?: string;
}

export class ChangeServiceDto {
  @IsIn(['6_MONTHS','12_MONTHS','CUSTOM']) servicePlan!: ServicePlan;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) serviceEndDate?: string;
}

export class PlatformPasswordDto {
  @IsString() @MinLength(8) @MaxLength(128) password!: string;
}
