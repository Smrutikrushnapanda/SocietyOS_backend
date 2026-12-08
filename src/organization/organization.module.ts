import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { OrganizationContextService } from './organization-context.service';
import { OrganizationGuard } from './organization.guard';
import { OrganizationService } from './organization.service';
import { OrganizationController } from './organization.controller';
import { PlatformOrganizationController, OrganizationServiceReminderController } from './platform-organization.controller';
import { PlatformOnboardingService } from './platform-onboarding.service';

@Module({
  imports: [DatabaseModule, AuthorizationModule],
  controllers: [OrganizationController, PlatformOrganizationController, OrganizationServiceReminderController],
  providers: [
    OrganizationContextService,
    OrganizationGuard,
    OrganizationService,
    PlatformOnboardingService,
  ],
  exports: [OrganizationContextService, OrganizationService],
})
export class OrganizationModule {}
