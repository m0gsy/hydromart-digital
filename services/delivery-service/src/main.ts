import 'reflect-metadata';

import { isAbsolute, join } from 'node:path';

import { VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';

import {
  configureDepotScope,
  enableMetrics,
  httpCapabilityLoader,
  httpDepotScopeResolver,
  protectDocs,
  startCapabilityRefresh,
  enableAuditTrail,
} from '@hydromart/platform';

import { AppModule } from './app.module';
import { DeliveryConfigService } from './config/delivery-config.service';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
  const logger = app.get(Logger);
  app.useLogger(logger);

  const config = app.get(DeliveryConfigService);

  app.use(helmet());

  const uploadsRoot = isAbsolute(config.storageLocalDir)
    ? config.storageLocalDir
    : join(process.cwd(), config.storageLocalDir);
  // DLV-5/AUTH-1: `serve-static` runs before every guard, so whatever sits here is public to
  // anyone with the URL. That is tolerable on a laptop and nowhere else — and in production
  // a local-driver file lives on disposable container disk anyway. deploy.sh already alerts
  // on STORAGE_DRIVER != s3; this makes sure the mistake cannot also publish the files.
  if (!config.isProduction) {
    app.useStaticAssets(uploadsRoot, { prefix: '/uploads' });
  }

  app.enableCors({ origin: config.corsOrigins, credentials: true });
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.enableShutdownHooks();

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Hydromart — Delivery Service')
    .setDescription('Driver assignment, delivery lifecycle, and proof of delivery.')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  // M12-11: production docs are Basic-auth'd, or not mounted at all when
  // DOCS_USER/DOCS_PASSWORD are unset. Open in development, unchanged.
  if (protectDocs(app)) {
    SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, swaggerConfig));
  }
  // Keep the RBAC matrix current without a deploy: poll auth-service for the super
  // admin's overrides. Failure leaves the compiled defaults in place, never a lockout.
  // A supervisor's depots are a resolved SET, too large and too mutable for a JWT. Fails
  // CLOSED if depot-service is unreachable: there is no safe default for tenant isolation.
  configureDepotScope(
    httpDepotScopeResolver({
      depotServiceUrl: process.env.DEPOT_SERVICE_URL,
      internalKey: process.env.INTERNAL_SERVICE_KEY,
    }),
  );
  startCapabilityRefresh(
    httpCapabilityLoader({
      authServiceUrl: process.env.AUTH_SERVICE_URL,
      internalKey: process.env.INTERNAL_SERVICE_KEY,
    }),
    { logger },
  );

  enableMetrics(app, 'delivery-service');

  // Every mutating request is recorded (who, what, from where); money changes are written first.

  enableAuditTrail(app, 'delivery-service');
  await app.listen(config.port, '0.0.0.0');
  logger.log(`delivery-service listening on port ${config.port}`, 'Bootstrap');
}

void bootstrap();
