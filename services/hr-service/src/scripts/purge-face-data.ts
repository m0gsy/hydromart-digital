/**
 * Delete every face we hold (owner, 2026-12-14). Run once, inside the hr container:
 *
 *   node dist/src/scripts/purge-face-data.js                     counts only
 *   CONFIRM=DELETE node dist/src/scripts/purge-face-data.js      deletes, for good
 *   SKIP_GALLERY=1 ...                                           when the NEO gallery is gone
 */
import { NestFactory } from '@nestjs/core';

import { AppModule } from '../app.module';
import { FacePurgeService } from '../application/services/face-purge.service';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['warn', 'error'] });
  try {
    const report = await app.get(FacePurgeService).run({
      apply: process.env.CONFIRM === 'DELETE',
      skipGallery: process.env.SKIP_GALLERY === '1',
    });
    process.stdout.write(`face purge: ${JSON.stringify(report)}\n`);
  } finally {
    await app.close();
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    process.stderr.write(`face purge failed, see above: ${String(err)}\n`);
    process.exit(1);
  },
);
