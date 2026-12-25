import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { OrganizationModule } from '../organization/organization.module';
import { RadioController, NativeRadioController } from './radio.controller';
import { RadioService } from './radio.service';

@Module({
  imports: [DatabaseModule, OrganizationModule],
  controllers: [RadioController, NativeRadioController],
  providers: [RadioService],
})
export class RadioModule {}