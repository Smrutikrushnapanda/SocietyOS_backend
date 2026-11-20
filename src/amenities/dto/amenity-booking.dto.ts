import { IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, IsUUID, Min } from 'class-validator';

class AmenityBookingDetailsDto {
  @IsUUID() @IsOptional() resident_id?: string;
  @IsUUID() @IsOptional() amenity_id?: string;
  @IsString() @IsNotEmpty() amenity: string;
  @IsString() @IsOptional() resident?: string;
  @IsString() @IsOptional() flat?: string;
  @IsString() @IsNotEmpty() slot: string;
  @IsInt() @Min(1) guests: number;
  @IsNumber() @IsOptional() @Min(0) amount?: number;
}

export class CreateAmenityBookingDto extends AmenityBookingDetailsDto {
  @IsString() @IsNotEmpty() date: string;
}

export class CreateAmenityBookingRangeDto extends AmenityBookingDetailsDto {
  @IsString() @IsNotEmpty() date_from: string;
  @IsString() @IsNotEmpty() date_to: string;
}

export class UpdateBookingStatusDto {
  @IsString() @IsNotEmpty() @IsIn(['Approved', 'Rejected', 'Cancelled', 'Revoked']) status: 'Approved' | 'Rejected' | 'Cancelled' | 'Revoked';
}
