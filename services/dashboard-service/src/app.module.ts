import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';

import {
  AllExceptionsFilter,
  GlobalValidationPipe,
  HTTP_LOG_OPTIONS,
  LOG_REDACT_PATHS,
  perClientThrottle,
} from '@hydromart/platform';

import { DashboardConfigService } from './config/dashboard-config.service';
import { envValidationSchema } from './config/env.validation';
import { DashboardModule } from './modules/dashboard.module';
import { HealthController } from './modules/health.controller';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: ['.env', '../../.env'],
      validationSchema: envValidationSchema,
    }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const isProduction = config.get<string>('NODE_ENV') === 'production';
        return {
          pinoHttp: {
            level: isProduction ? 'info' : 'debug',
            transport: isProduction ? undefined : { target: 'pino-pretty' },
            redact: [...LOG_REDACT_PATHS],
            autoLogging: true,
            ...HTTP_LOG_OPTIONS,
          },
        };
      },
    }),
    ThrottlerModule.forRootAsync({
      inject: [DashboardConfigService],
      imports: [DashboardModule],
      useFactory: (config: DashboardConfigService) =>
        perClientThrottle([
          { ttl: config.rateLimit.ttlSeconds * 1000, limit: config.rateLimit.limit },
        ]),
    }),
    DashboardModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_PIPE, useClass: GlobalValidationPipe },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
