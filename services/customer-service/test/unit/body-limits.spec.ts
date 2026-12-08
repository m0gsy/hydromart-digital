import 'reflect-metadata';

import type { INestApplication } from '@nestjs/common';
import express from 'express';
import request from 'supertest';

import { configureBodyLimits, IMPORT_BODY_LIMIT, IMPORT_ROUTE } from '../../src/http/body-limits';

/** A real 239-row prospect file was refused with 413 by Express's 100 KB default. */
function appWithLimits(): express.Express {
  const app = express();
  configureBodyLimits(app as unknown as INestApplication);
  app.use((req, res) => {
    res.json({ size: JSON.stringify(req.body ?? {}).length });
  });
  return app;
}

const blob = (chars: number): { note: string } => ({ note: 'a'.repeat(chars) });

describe('customer-service body limits', () => {
  it('accepts a ~300 KB body on the prospect import route', async () => {
    const res = await request(appWithLimits()).post(IMPORT_ROUTE).send(blob(300_000));

    expect(res.status).toBe(200);
  });

  it('refuses a body over the import limit on that route', async () => {
    const res = await request(appWithLimits())
      .post(IMPORT_ROUTE)
      .send(blob(IMPORT_BODY_LIMIT + 1));

    expect(res.status).toBe(413);
  });

  it('keeps every other route on the 100 KB default', async () => {
    const app = appWithLimits();

    expect((await request(app).post('/api/v1/addresses').send(blob(300_000))).status).toBe(413);
    expect((await request(app).post('/api/v1/addresses').send(blob(1_000))).status).toBe(200);
  });

  it('parses urlencoded bodies on the default limit', async () => {
    const res = await request(appWithLimits()).post('/api/v1/addresses').type('form').send({ a: 'b' });

    expect(res.status).toBe(200);
    expect(res.body.size).toBeGreaterThan(2);
  });
});
