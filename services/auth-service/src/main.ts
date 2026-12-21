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
  httpDepotScopeResolver,
  protectDocs,
  startCapabilityRefresh,
  AUDIT_MUTATION_SINK,
  enableAuditTrail,
} from '@hydromart/platform';

import { AppModule } from './app.module';
import { AccessMatrixService } from './application/services/access-matrix.service';
import { AuthConfigService } from './config/auth-config.service';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });

  // Structured logging as the app logger.
  const logger = app.get(Logger);
  app.useLogger(logger);

  const config = app.get(AuthConfigService);

  // auth-service owns the override table, so it reads straight from the database
  // instead of calling its own HTTP endpoint. Same refresher, same fail-open rule.
  const matrix = app.get(AccessMatrixService);
  // snapshot(), NOT patch(): the refresher applies whatever it is handed, and a bare patch reads as
  // "no custom roles, no depot exceptions, no role settings" - it would wipe this process's own
  // copy of them on every tick, while the console (which reads the database) looks correct.
  startCapabilityRefresh(() => matrix.snapshot(), { logger });

  // The staff directory and the driver roster are read by supervisors and depot managers,
  // whose depots live in depot-service's hierarchy. Without this the DepotScopeGuard
  // registered in auth.module cannot resolve them, and a multi-depot caller keeps only the
  // depot their own token carries — which for a manager is none.
  configureDepotScope(
    httpDepotScopeResolver({
      depotServiceUrl: process.env.DEPOT_SERVICE_URL,
      internalKey: process.env.INTERNAL_SERVICE_KEY,
    }),
  );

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
  app.enableCors({
    origin: config.corsOrigins,
    credentials: true,
    // AUTH-7: PUT is served (the access matrix), so a browser preflight must be allowed it.
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.enableShutdownHooks();

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Hydromart — Auth Service')
    // M1-04: login is phone OTP only. Google Sign-In was decided AGAINST — there is no
    // /auth/google endpoint and no button in the app, so the docs must not imply one.
    .setDescription('Authentication & identity API (phone OTP, sessions).')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  // M12-11: production docs are Basic-auth'd, or not mounted at all when
  // DOCS_USER/DOCS_PASSWORD are unset. Open in development, unchanged.
  if (protectDocs(app)) {
    SwaggerModule.setup('docs', app, document);
  }

  enableMetrics(app, 'auth-service');
  // Every mutating request is recorded; auth-service writes its own table directly instead of posting to itself.
  enableAuditTrail(app, 'auth-service', { sink: app.get(AUDIT_MUTATION_SINK, { strict: false }) });
  await app.listen(config.port, '0.0.0.0');
  logger.log(`auth-service listening on port ${config.port}`, 'Bootstrap');
}

void bootstrap();
