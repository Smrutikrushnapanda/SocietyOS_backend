import { WhatsAppTemplateService } from './whatsapp-template.service';
import { Module, forwardRef } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { OrganizationModule } from '../organization/organization.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { AuditModule } from '../audit/audit.module';
import { WHATSAPP_PROVIDER } from './interfaces/whatsapp-provider.interface';
import { WahaWhatsAppProvider } from './providers/waha-whatsapp.provider';
import { MockWhatsAppProvider } from './providers/mock-whatsapp.provider';
import { WhatsAppService } from './whatsapp.service';
import { WhatsAppWebhookController } from './whatsapp.controller';
import { AdminWhatsAppController } from './admin-whatsapp.controller';
import { WhatsAppEventsService } from './whatsapp-events.service';
import { GroqAnswerService } from './ai/groq-answer.service';
import { ResidentAiContextService } from './ai/resident-ai-context.service';
import { WhatsAppAiService } from './ai/whatsapp-ai.service';
import { Redis } from 'ioredis';
import { whatsappAiConfig } from './ai/ai.config';

@Module({
  imports: [
    DatabaseModule,
    forwardRef(() => OrganizationModule),
    AuthorizationModule,
    AuditModule,
  ],
  controllers: [WhatsAppWebhookController, AdminWhatsAppController],
  providers: [
    {
      provide: 'WHATSAPP_AI_REDIS',
      inject: ['REDIS_CLIENT'],
      useFactory: (existing: Redis) => {
        if (!whatsappAiConfig().enabled) return existing;
        // Assistant locks must never fall back to independent per-process stores.
        const redis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
          maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 5000,
          commandTimeout: 5000, retryStrategy: times => Math.min(times * 500, 10000),
        });
        redis.on('error', () => {});
        return redis;
      },
    },
    {
      provide: WHATSAPP_PROVIDER,
      useFactory: () => {
        const mode = process.env.WHATSAPP_PROVIDER?.toLowerCase();
        if (mode === 'mock') {
          return new MockWhatsAppProvider();
        }
        return new WahaWhatsAppProvider();
      },
    },
    WhatsAppService,
    WhatsAppTemplateService,
    WhatsAppEventsService,
    GroqAnswerService,
    ResidentAiContextService,
    WhatsAppAiService,
  ],
  exports: [WhatsAppService, WhatsAppEventsService, WHATSAPP_PROVIDER],
})
export class WhatsAppModule {}
