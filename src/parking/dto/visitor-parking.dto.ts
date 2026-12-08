import { IsString, MaxLength } from 'class-validator';

export class VisitorParkingDto {
  @IsString()
  @MaxLength(30)
  vehicle_plate: string;
}