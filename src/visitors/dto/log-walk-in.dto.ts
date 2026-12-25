import { IsString, IsNotEmpty, IsOptional, IsUUID, MaxLength, Matches } from 'class-validator';

export class LogWalkInDto {
  @IsString() @IsNotEmpty() @MaxLength(150) name: string;
  @IsString() @IsOptional() @Matches(/^(?:[6-9]\d{9})?$/) mobile?: string;
  @IsUUID() host_resident_id: string;
  @IsString() @IsNotEmpty() @MaxLength(200) visit_purpose: string;
  @IsString() @IsOptional() @MaxLength(24) vehicle_plate?: string | null;
}