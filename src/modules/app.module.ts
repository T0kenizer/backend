import { MikroOrmModule } from '@mikro-orm/nestjs';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { AccountConfirmationsModule } from '@modules/account-confirmations/account-confirmations.module';
import { AccountDeletionsModule } from '@modules/account-deletions/account-deletions.module';
import { CommandsModule } from '@modules/commands/commands.module';
import { ConfigModule } from '@modules/config/config.module';
import { ConfigService } from '@modules/config/config.service';
import { FilesModule } from '@modules/files/files.module';
import { GameCoreModule } from '@modules/game-core/game-core.module';
import { HealthController } from '@modules/health.controller';
import { MailModule } from '@modules/mail/mail.module';
import { OffersModule } from '@modules/offers/offers.module';
import { PasswordResetsModule } from '@modules/password-resets/password-resets.module';
import { PlansModule } from '@modules/plans/plans.module';
import { RedisThrottlerStorage } from '@modules/redis/redis-throttler.storage';
import { RedisModule } from '@modules/redis/redis.module';
import { RedisQueueService } from '@modules/redis/services/redis-queue.service';
import { RedisService } from '@modules/redis/services/redis.service';
import { SessionsModule } from '@modules/sessions/sessions.module';
import { isStripeEnabled } from '@modules/stripe/stripe.utils';
import { SubscriptionsModule } from '@modules/subscriptions/subscriptions.module';
import { UsersModule } from '@modules/users/users.module';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConditionalModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ZodSerializerInterceptor } from 'nestjs-zod';

@Module({
  imports: [
    BullModule.forRootAsync({
      imports: [RedisModule],
      inject: [RedisQueueService],
      useFactory: (redisQueue: RedisQueueService) => ({
        connection: redisQueue.bullConnection,
      }),
    }),
    MikroOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        driver: PostgreSqlDriver,
        host: config.get('POSTGRES_HOST'),
        port: config.get('POSTGRES_PORT'),
        user: config.get('POSTGRES_USER'),
        password: config.get('POSTGRES_PASSWORD'),
        dbName: config.get('POSTGRES_DB'),
        autoLoadEntities: true,
      }),
    }),
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        throttlers: [{ ttl: 60_000, limit: 120 }],
        storage: new RedisThrottlerStorage(redis),
      }),
    }),
    CommandsModule,
    ConfigModule,
    MailModule,
    RedisModule,
    SessionsModule,
    UsersModule,
    FilesModule,
    PasswordResetsModule,
    AccountDeletionsModule,
    AccountConfirmationsModule,
    GameCoreModule,
    ConditionalModule.registerWhen(SubscriptionsModule, isStripeEnabled),
    OffersModule,
    PlansModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
