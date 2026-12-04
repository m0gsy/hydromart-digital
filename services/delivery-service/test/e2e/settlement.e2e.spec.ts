import { randomUUID } from 'node:crypto';
import { TOKEN_AUDIENCE, TOKEN_ISSUER } from '@hydromart/platform';

import { INestApplication, VersioningType } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AllExceptionsFilter, GlobalValidationPipe, Role } from '@hydromart/platform';

import { DeliveryModule } from '../../src/modules/delivery.module';
import { DELIVERY_TOKENS } from '../../src/application/tokens';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { envValidationSchema } from '../../src/config/env.validation';
import { DeliveryStatus } from '../../src/domain/delivery-status';
import { ShiftStatus } from '../../src/domain/shift';
import {
  FakeCashCollection,
  FakeCourierPayout,
  InMemoryDeliveryRepository,
  InMemorySettlementRepository,
  InMemoryShiftRepository,
} from '../support/fakes';

const SECRET = 'test-access-secret-that-is-long-enough-01';
const INTERNAL_KEY = 'test-internal-service-key-01';
const DEPOT_ID = '00000000-0000-4000-8000-000000000001';

describe('Cash settlement HTTP flows (e2e)', () => {
  let app: INestApplication;
  const driverId = randomUUID();
  const shiftId = randomUUID();
  const shifts = new InMemoryShiftRepository();
  const deliveries = new InMemoryDeliveryRepository();
  const settlements = new InMemorySettlementRepository();
  const cash = new FakeCashCollection();
  /*
   * CA-2-32: the shortfall debit is now POSTED before the settlement claims it was, and a
   * push that does not land refuses the verify. This suite never overrode the payout port,
   * so it was reaching the real HTTP adapter with no payout-service behind it — harmless
   * while the call was fire-and-forget, and a 422 the moment it stopped being.
   */
  const payout = new FakeCourierPayout();

  beforeAll(async () => {
    process.env.DELIVERY_DATABASE_URL = 'postgresql://u:p@localhost:5432/db?schema=public';
    process.env.JWT_ACCESS_SECRET = SECRET;
    process.env.ORDER_SERVICE_URL = 'http://localhost:3004';
    process.env.DEPOT_SERVICE_URL = 'http://localhost:3007';
    process.env.PAYMENT_SERVICE_URL = 'http://localhost:3005';
    // An ended shift with one delivered order — the settlement window.
    shifts.rows.push({
      id: shiftId,
      driverId,
      depotId: DEPOT_ID,
      status: ShiftStatus.ENDED,
      checkInAt: new Date(0),
      checkInLat: 0,
      checkInLng: 0,
      expectedEndAt: new Date(1),
      checkOutAt: new Date(8_640_000_000_000),
      checkOutLat: 0,
      checkOutLng: 0,
      breakSecondsUsed: 0,
      breakStartedAt: null,
    });
    const delivery = await deliveries.create({
      orderId: randomUUID(),
      orderNumber: 'HM-1',
      driverId,
      depotId: DEPOT_ID,
      destinationAddress: 'x',
      destinationLat: null,
      destinationLng: null,
      recipientPhone: null,
      items: null,
      // C1: the COD written at assignment. Proof of delivery never confirms the payment,
      // so this — not the PAID-cash read — is what the courier owes at end of shift.
      codAmount: 75000,
      notes: null,
    });
    await deliveries.applyStatus(
      delivery.id,
      DeliveryStatus.ASSIGNED,
      DeliveryStatus.DELIVERED,
      { deliveredAt: new Date() },
      driverId,
      null,
    );
    // payment-service still says nothing was PAID: the courier skipped "Terima uang".
    cash.result = { total: 0, count: 0, byOrder: [] };

    const prismaStub = { onModuleInit: jest.fn(), onModuleDestroy: jest.fn() };
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validationSchema: envValidationSchema,
          validationOptions: { allowUnknown: true },
          load: [
            () => ({
              NODE_ENV: 'test',
              DELIVERY_SERVICE_PORT: 3006,
              DELIVERY_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
              JWT_ACCESS_SECRET: SECRET,
              INTERNAL_SERVICE_KEY: INTERNAL_KEY,
              ORDER_SERVICE_URL: 'http://localhost:3004',
              DEPOT_SERVICE_URL: 'http://localhost:3007',
              PAYMENT_SERVICE_URL: 'http://localhost:3005',
              MAX_ACTIVE_DELIVERIES_PER_DRIVER: 1,
              SHIFT_CHECKIN_RADIUS_M: 200,
              SHIFT_LENGTH_HOURS: 8,
              SHIFT_BREAK_QUOTA_MINUTES: 60,
              CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
              RATE_LIMIT_TTL_SECONDS: 60,
              RATE_LIMIT_MAX: 100,
            }),
          ],
        }),
        DeliveryModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .overrideProvider(DELIVERY_TOKENS.DeliveryRepository)
      .useValue(deliveries)
      .overrideProvider(DELIVERY_TOKENS.ShiftRepository)
      .useValue(shifts)
      .overrideProvider(DELIVERY_TOKENS.SettlementRepository)
      .useValue(settlements)
      .overrideProvider(DELIVERY_TOKENS.CashCollection)
      .useValue(cash)
      .overrideProvider(DELIVERY_TOKENS.CourierPayout)
      .useValue(payout)
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(new GlobalValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => app.getHttpServer();
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const token = (sub: string, role: Role, depotId?: string) =>
    app.get(JwtService).sign(
      { sub, role, phone: '+62', depotId },
      {
        secret: app.get(ConfigService).getOrThrow<string>('JWT_ACCESS_SECRET'),
        issuer: TOKEN_ISSUER,
        audience: TOKEN_AUDIENCE,
      },
    );

  let settlementId: string;

  it('lets the courier deposit a shift’s cash and snapshots the expected total', async () => {
    const res = await request(server())
      .post('/api/v1/driver/settlement')
      .set(auth(token(driverId, Role.STAFF_DEPOT)))
      .send({ shiftId, depositedAmount: 60000 })
      .expect(201);
    expect(res.body).toMatchObject({
      status: 'SUBMITTED',
      expectedAmount: 75000,
      depositedAmount: 60000,
      variance: -15000,
    });
    settlementId = res.body.id;
  });

  /*
   * The cashier screen states this threshold in its own note — "wajib untuk setoran lebih
   * di atas Rp5.000" — as a literal, next to a rule the server enforces from a constant.
   * Two places holding one number, and the screen is the one nobody would remember to
   * change. It reads the number now, from the side that refuses the deposit.
   */
  it('publishes the surplus-note threshold the cashier screen states', async () => {
    const res = await request(server())
      .get('/api/v1/settlements/rules')
      .set(auth(token(randomUUID(), Role.MANAGER, DEPOT_ID)))
      .expect(200);
    expect(res.body).toEqual({ surplusNoteThresholdIdr: 5000 });
  });

  // D1 follow-up: the REAL InternalAuthGuard stands on the courier-deposit lookup payment-service calls.
  it('refuses the courier-deposit lookup without the internal key, and answers with it', async () => {
    const orderId = randomUUID();
    await request(server())
      .get(`/api/v1/settlements/internal/courier-deposit/${orderId}`)
      .expect(401);
    await request(server())
      .get(`/api/v1/settlements/internal/courier-deposit/${orderId}`)
      .set('x-internal-key', 'wrong-key-wrong-key-wrong')
      .expect(401);
    const res = await request(server())
      .get(`/api/v1/settlements/internal/courier-deposit/${orderId}`)
      .set('x-internal-key', INTERNAL_KEY)
      .expect(200);
    expect(res.body).toEqual({ orderId, status: 'NONE' });
  });

  // The REAL InternalAuthGuard stands on the nightly shift closer the scheduler calls.
  it('refuses the nightly shift close without the internal key, and answers with it', async () => {
    await request(server()).post('/api/v1/shifts/internal/close-forgotten').expect(401);
    const res = await request(server())
      .post('/api/v1/shifts/internal/close-forgotten')
      .set('x-internal-key', INTERNAL_KEY)
      .expect(200);
    expect(res.body).toMatchObject({ ok: true, closed: 0, failed: 0 });
  });

  it('forbids a courier from verifying a settlement', async () => {
    await request(server())
      .post(`/api/v1/settlements/${settlementId}/verify`)
      .set(auth(token(driverId, Role.STAFF_DEPOT)))
      .send({ chargedToDriver: true })
      .expect(403);
  });

  it('a rejected charge needs a reason and returns the deposit uncharged', async () => {
    // Own settlement so the main flow below is untouched.
    const other = await request(server())
      .post('/api/v1/settlements/00000000-0000-4000-8000-0000000000aa/reject-charge')
      .set(auth(token(randomUUID(), Role.MANAGER, DEPOT_ID)))
      .send({ note: 'x' });
    expect(other.status).toBe(404);

    await request(server())
      .post(`/api/v1/settlements/${settlementId}/verify`)
      .set(auth(token(randomUUID(), Role.MANAGER, DEPOT_ID)))
      .send({ chargedToDriver: true })
      .expect(201);
    const res = await request(server())
      .post(`/api/v1/settlements/${settlementId}/reject-charge`)
      .set(auth(token(randomUUID(), Role.MANAGER, DEPOT_ID)))
      .send({ note: 'kurir sudah setor' })
      .expect(201);
    expect(res.body).toMatchObject({ status: 'SUBMITTED', chargeRequestedBy: null });
    expect(res.body.note).toContain('kurir sudah setor');
  });

  it('charges the shortfall only after a second, different manager approves', async () => {
    const raiser = randomUUID();
    const raised = await request(server())
      .post(`/api/v1/settlements/${settlementId}/verify`)
      // Cashier must be assigned to the settlement's own depot (by-id depot guard).
      .set(auth(token(raiser, Role.MANAGER, DEPOT_ID)))
      .send({ chargedToDriver: true })
      .expect(201);
    expect(raised.body).toMatchObject({
      status: 'SUBMITTED',
      chargedToDriver: false,
      chargeRequestedBy: raiser,
    });

    // The raiser cannot sign their own charge.
    await request(server())
      .post(`/api/v1/settlements/${settlementId}/approve-charge`)
      .set(auth(token(raiser, Role.MANAGER, DEPOT_ID)))
      .expect(403);

    const res = await request(server())
      .post(`/api/v1/settlements/${settlementId}/approve-charge`)
      .set(auth(token(randomUUID(), Role.MANAGER, DEPOT_ID)))
      .expect(201);
    expect(res.body).toMatchObject({ status: 'VERIFIED', chargedToDriver: true });
  });

  it("hides another courier's settlement", async () => {
    await request(server())
      .get(`/api/v1/driver/settlement/${settlementId}`)
      .set(auth(token(randomUUID(), Role.STAFF_DEPOT)))
      .expect(404);
  });
});
