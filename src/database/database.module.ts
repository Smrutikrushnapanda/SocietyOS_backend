import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { initializeDataSource } from './data-source';
import { RedisModule } from '../redis/redis.module';

@Module({
  imports: [RedisModule],
  providers: [
    {
      provide: DataSource,
      useFactory: async () => await initializeDataSource(),
    },
  ],
  exports: [DataSource, RedisModule],
})
export class DatabaseModule {}
