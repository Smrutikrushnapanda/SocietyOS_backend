import { IsString, Matches, MaxLength } from 'class-validator';

export class ValidateVisitorPassDto {
  @IsString()
  @MaxLength(45)
  @Matches(/^(SOC-PASS-)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  token: string;
}
