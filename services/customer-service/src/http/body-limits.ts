import type { INestApplication } from '@nestjs/common';
import { json, urlencoded } from 'express';

/** AREA-T candidate files: ~530 B per real row, up to ~1.7 KB at the DTO caps, 500 rows max. */
export const IMPORT_ROUTE = '/api/v1/b2b-prospects/import';
export const IMPORT_BODY_LIMIT = 1024 * 1024;

/** Express's own default, which is what Nest registers when `bodyParser` is left on. */
const DEFAULT_BODY_LIMIT = '100kb';

/**
 * Own the body parsers (main.ts creates the app with `bodyParser: false`), as hr-service
 * does for face captures (B-15). Nest's 100 KB default refused a real 239-row prospect
 * import with 413. The big budget stays on that one route: a large limit everywhere would
 * be a free memory-pressure lever for unauthenticated callers.
 *
 * The first matching parser wins: body-parser marks the request as read, so the general
 * parser below skips a body the import parser already consumed.
 */
export function configureBodyLimits(app: INestApplication): void {
  app.use(IMPORT_ROUTE, json({ limit: IMPORT_BODY_LIMIT }));
  app.use(json({ limit: DEFAULT_BODY_LIMIT }));
  app.use(urlencoded({ extended: true, limit: DEFAULT_BODY_LIMIT }));
}
