import { Logger, Module, OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';

@Module({
  providers: [
    {
      provide: Redis,
      useFactory: () => {
        const logger = new Logger(RedisModule.name);
        const client = new Redis(process.env.REDIS_URL?.trim() || 'redis://127.0.0.1:6379', {
          enableOfflineQueue: false,
          autoResendUnfulfilledCommands: false,
          maxRetriesPerRequest: 1,
          connectTimeout: 5000,
          commandTimeout: 5000,
          retryStrategy: (attempt) => Math.min(attempt * 200, 3000),
        });
        let unavailable = false;
        client.on('error', () => {
          if (unavailable) return;
          unavailable = true;
          logger.warn('Redis unavailable. Reconnecting.');
        });
        client.on('ready', () => {
          unavailable = false;
          logger.log('Redis ready.');
        });
        return client;
      },
    },
    { provide: 'REDIS_CLIENT', useExisting: Redis },
  ],
  exports: [Redis, 'REDIS_CLIENT'],
})
export class RedisModule implements OnModuleDestroy {
  constructor(private readonly redis: Redis) {}

  onModuleDestroy(): void {
    this.redis.disconnect();
  }
}
