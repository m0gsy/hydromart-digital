import { INestApplication, VersioningType } from '@nestjs/common';
import { TOKEN_AUDIENCE, TOKEN_ISSUER } from '@hydromart/platform';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AllExceptionsFilter, GlobalValidationPipe, Role } from '@hydromart/platform';

import { DepotModule } from '../../src/modules/depot.module';
import { DEPOT_TOKENS } from '../../src/application/tokens';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { envValidationSchema } from '../../src/config/env.validation';
import { InMemoryDepotRepository, InMemoryInventoryRepository } from '../support/fakes';

const SECRET = 'test-access-secret-that-is-long-enough-01';
const INTERNAL_KEY = 'test-internal-service-key-01';
const internalKey = () => ({ 'x-internal-key': INTERNAL_KEY });

const depotBody = {
  code: 'JKT-01',
  name: 'Depot Cikini',
  ownershipType: 'HKP',
  address: 'Jl. Cikini Raya No. 1',
  city: 'Jakarta Pusat',
  province: 'DKI Jakarta',
  lat: -6.1944,
  lng: 106.8412,
  deliveryFee: 5000,
};

describe('Depot & Inventory HTTP flows (e2e)', () => {
  let app: INestApplication;
  let managerToken: string;
  // Opening a depot is `depotLifecycle` (head office), not the depot manager's `depotAdmin`.
  let headOfficeToken: string;
  let operatorToken: string;
  let customerToken: string;
  let ownerToken: string;
  // Owner decision 2026-11-21: what order-service says this depot is still owed.
  let ledgerPending = 0;
  // Mint a staff token optionally bound to a depot — depot operators/managers are locked to
  // their assignedDepotId by the platform DepotScopeGuard, so `:depotId`/`?depotId` calls need
  // a token carrying the depot they act on.
  let signStaff: (role: Role, depotId?: string | null) => string;
  const OWNER_SUB = '99999999-9999-4999-8999-999999999999';

  beforeAll(async () => {
    process.env.DEPOT_DATABASE_URL = 'postgresql://u:p@localhost:5432/db?schema=public';
    process.env.JWT_ACCESS_SECRET = SECRET;
    // The validation schema defaults INTERNAL_SERVICE_KEY to '' and that shadows the
    // load() value, so set it on the env too (same as promo/order e2e) — otherwise the
    // InternalAuthGuard reads the empty default and rejects.
    process.env.INTERNAL_SERVICE_KEY = INTERNAL_KEY;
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
              DEPOT_SERVICE_PORT: 3007,
              DEPOT_DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
              JWT_ACCESS_SECRET: SECRET,
              INTERNAL_SERVICE_KEY: INTERNAL_KEY,
              CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
              RATE_LIMIT_TTL_SECONDS: 60,
              RATE_LIMIT_MAX: 100,
            }),
          ],
        }),
        DepotModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .overrideProvider(DEPOT_TOKENS.DepotRepository)
      .useValue(new InMemoryDepotRepository())
      .overrideProvider(DEPOT_TOKENS.InventoryRepository)
      .useValue(new InMemoryInventoryRepository())
      // DEP-10: the real probe counts rows through Prisma; this stub has none, and nothing is
      // in flight in a fresh in-memory depot.
      .overrideProvider(DEPOT_TOKENS.DeactivationProbe)
      .useValue({ blockers: async () => [] })
      .overrideProvider(DEPOT_TOKENS.OrderLedger)
      .useValue({ pendingRevenue: async () => ledgerPending })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(new GlobalValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();

    const secret = app.get(ConfigService).getOrThrow<string>('JWT_ACCESS_SECRET');
    const jwt = app.get(JwtService);
    signStaff = (role, depotId) =>
      jwt.sign(
        { sub: 's', role, phone: '+62', depotId: depotId ?? null },
        { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
      );
    managerToken = signStaff(Role.MANAGER);
    headOfficeToken = signStaff(Role.HEAD_OFFICE);
    operatorToken = signStaff(Role.KEPALA_DEPOT);
    customerToken = jwt.sign(
      { sub: 'c', role: Role.CUSTOMER, phone: '+62' },
      { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
    );
    ownerToken = jwt.sign(
      { sub: OWNER_SUB, role: Role.FRANCHISE_OWNER, phone: '+62' },
      { secret, issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => app.getHttpServer();
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

  it('browses depots publicly (no token)', async () => {
    const res = await request(server()).get('/api/v1/depots').expect(200);
    expect(res.body).toMatchObject({ total: 0, page: 1 });
  });

  it('forbids depot creation for anonymous (401) and customer (403)', async () => {
    await request(server()).post('/api/v1/depots').send(depotBody).expect(401);
    await request(server())
      .post('/api/v1/depots')
      .set(auth(customerToken))
      .send(depotBody)
      .expect(403);
  });

  it('forbids depot creation for a depot operator (403 — manager only)', async () => {
    await request(server())
      .post('/api/v1/depots')
      .set(auth(operatorToken))
      .send(depotBody)
      .expect(403);
  });

  it('runs the full depot + inventory lifecycle', async () => {
    // manager creates a depot
    const created = await request(server())
      .post('/api/v1/depots')
      .set(auth(headOfficeToken))
      .send(depotBody)
      .expect(201);
    const depotId = created.body.id;
    expect(created.body.deliveryFee).toBe(5000);
    // Depot staff are now locked to their own depot — bind tokens to the created depot.
    // AUTHZ-A1: the by-id stock routes below check the LINE's depot against the caller's,
    // so `operatorToken` (a KEPALA_DEPOT carrying no depot at all) can no longer touch
    // them — which is the point: that token could previously adjust any depot's stock by
    // id. The lifecycle runs as an operator who actually works at this depot.
    const oprAt = signStaff(Role.MANAGER, depotId);
    const mgrAt = signStaff(Role.MANAGER, depotId);
    const headAt = signStaff(Role.KEPALA_DEPOT, depotId);

    // depot shows in public browse
    await request(server())
      .get('/api/v1/depots?search=cikini')
      .expect(200)
      .expect((r) => {
        expect(r.body.total).toBe(1);
      });

    // operator adds a galon stock line with opening balance
    const line = await request(server())
      .post(`/api/v1/depots/${depotId}/inventory`)
      .set(auth(oprAt))
      .send({
        itemType: 'GALON',
        label: 'Galon 19L',
        unit: 'unit',
        quantity: 100,
        minimumStock: 20,
      })
      .expect(201);
    const itemId = line.body.id;
    expect(line.body.quantity).toBe(100);

    // a customer cannot touch inventory (403)
    await request(server())
      .post(`/api/v1/inventory/${itemId}/adjust`)
      .set(auth(customerToken))
      .send({ delta: -5 })
      .expect(403);

    // operator adjusts stock below the minimum
    await request(server())
      .post(`/api/v1/inventory/${itemId}/adjust`)
      .set(auth(headAt))
      .send({ delta: -85, reason: 'sales' })
      .expect(201)
      .expect((r) => {
        expect(r.body.quantity).toBe(15);
        expect(r.body.lowStock).toBe(true);
      });

    // low-stock report surfaces the line
    await request(server())
      .get(`/api/v1/inventory/low-stock?depotId=${depotId}`)
      .set(auth(mgrAt))
      .expect(200)
      .expect((r) => {
        expect(r.body).toHaveLength(1);
        expect(r.body[0].id).toBe(itemId);
      });

    // opname reconciles to a counted quantity and records variance
    await request(server())
      .post(`/api/v1/inventory/${itemId}/opname`)
      .set(auth(headAt))
      .send({ countedQuantity: 12, reason: 'monthly' })
      .expect(201)
      .expect((r) => expect(r.body.quantity).toBe(12));

    // movement history: RECEIPT + ADJUSTMENT + OPNAME
    await request(server())
      .get(`/api/v1/inventory/${itemId}/movements`)
      .set(auth(headAt))
      .expect(200)
      .expect((r) => expect(r.body).toHaveLength(3));

    // AUTHZ-A1 over HTTP: a depot head from somewhere else knows the line id (the movement
    // export prints it) and gets nothing — read or write.
    const elsewhere = signStaff(Role.KEPALA_DEPOT, '99999999-9999-4999-8999-999999999999');
    await request(server()).get(`/api/v1/inventory/${itemId}`).set(auth(elsewhere)).expect(403);
    await request(server())
      .post(`/api/v1/inventory/${itemId}/opname`)
      .set(auth(elsewhere))
      .send({ countedQuantity: 0, reason: 'bukan depot saya' })
      .expect(403);
    // ...and the stock is exactly where the depot's own count left it.
    await request(server())
      .get(`/api/v1/inventory/${itemId}`)
      .set(auth(headAt))
      .expect(200)
      .expect((r) => expect(r.body.quantity).toBe(12));
  });

  it('deducts PRODUK stock on order completion (consume), needs internal key (SEC-2)', async () => {
    const productId = '44444444-4444-4444-8444-444444444444';
    const unstockedId = '66666666-6666-4666-8666-666666666666';
    const orderId = '55555555-5555-4555-8555-555555555555';
    const depotId = (
      await request(server())
        .post('/api/v1/depots')
        .set(auth(headOfficeToken))
        .send({ ...depotBody, code: 'CONS-01' })
        .expect(201)
    ).body.id;
    const oprAt = signStaff(Role.MANAGER, depotId);
    const itemId = (
      await request(server())
        .post(`/api/v1/depots/${depotId}/inventory`)
        .set(auth(oprAt))
        .send({
          itemType: 'PRODUK',
          productId,
          label: 'Air RO',
          unit: 'unit',
          quantity: 50,
          minimumStock: 0,
        })
        .expect(201)
    ).body.id;

    // a forwarded end-user token (even a customer's) can no longer trigger consumption —
    // only the internal service key is accepted (SEC-2)
    await request(server())
      .post(`/api/v1/depots/${depotId}/inventory/consume`)
      .set(auth(customerToken))
      .send({ orderId, items: [{ productId, quantity: 4 }] })
      .expect(401);

    // order-service consumes with the internal key; unstocked product is skipped
    await request(server())
      .post(`/api/v1/depots/${depotId}/inventory/consume`)
      .set(internalKey())
      .send({
        orderId,
        items: [
          { productId, quantity: 4 },
          { productId: unstockedId, quantity: 1 },
        ],
      })
      .expect(201)
      .expect((r) => {
        expect(r.body.consumed).toEqual([productId]);
        expect(r.body.skipped).toEqual([unstockedId]);
      });

    await request(server())
      .get(`/api/v1/inventory/${itemId}`)
      .set(auth(oprAt))
      .expect(200)
      .expect((r) => expect(r.body.quantity).toBe(46));
  });

  // INV-1, over HTTP and through the real guards: a counter sale voided before its stock consume
  // landed has nothing to put back, so the checkout hold is released and the shelf count is untouched.
  it('releases the hold, and puts nothing back, when a sale is voided before its consume landed (INV-1)', async () => {
    const productId = '77777777-7777-4777-8777-777777777777';
    const orderId = '88888888-8888-4888-8888-888888888888';
    const depotId = (
      await request(server())
        .post('/api/v1/depots')
        .set(auth(headOfficeToken))
        .send({ ...depotBody, code: 'VOID-01' })
        .expect(201)
    ).body.id;
    const oprAt = signStaff(Role.MANAGER, depotId);
    const itemId = (
      await request(server())
        .post(`/api/v1/depots/${depotId}/inventory`)
        .set(auth(oprAt))
        .send({
          itemType: 'PRODUK',
          productId,
          label: 'Air RO',
          unit: 'unit',
          quantity: 50,
          minimumStock: 0,
        })
        .expect(201)
    ).body.id;
    const items = [{ productId, quantity: 4 }];

    await request(server())
      .post(`/api/v1/depots/${depotId}/inventory/reserve`)
      .set(internalKey())
      .send({ orderId, items })
      .expect(201);
    await request(server())
      .get(`/api/v1/inventory/${itemId}`)
      .set(auth(oprAt))
      .expect(200)
      .expect((r) => expect(r.body.reserved).toBe(4));

    await request(server())
      .post(`/api/v1/depots/${depotId}/inventory/restock`)
      .set(internalKey())
      .send({ orderId, items })
      .expect(201)
      .expect((r) =>
        expect(r.body).toEqual({ orderId, depotId, restocked: [], released: [productId], skipped: [] }),
      );
    // The consume that was already on its way when the sale was voided takes nothing off the shelf.
    await request(server())
      .post(`/api/v1/depots/${depotId}/inventory/consume`)
      .set(internalKey())
      .send({ orderId, items })
      .expect(201);

    await request(server())
      .get(`/api/v1/inventory/${itemId}`)
      .set(auth(oprAt))
      .expect(200)
      .expect((r) => {
        expect(r.body.quantity).toBe(50);
        expect(r.body.reserved).toBe(0);
      });
  });

  // INV-2: the scheduler's hourly round answers the internal key only. Nothing old is held here
  // (the hold above was released), so it is a clean round and never has to reach order-service.
  it('runs the hold sweep for the internal key only; a round with nothing old is a clean one (INV-2)', async () => {
    const url = '/api/v1/inventory/internal/reconcile-holds';
    await request(server()).post(url).expect(401);
    await request(server()).post(url).set(auth(managerToken)).expect(401);
    await request(server())
      .post(url)
      .set(internalKey())
      .expect(200)
      .expect((r) =>
        expect(r.body).toEqual({
          orders: 0,
          released: 0,
          kept: 0,
          stuck: 0,
          failed: 0,
          capped: false,
          ok: true,
        }),
      );
  });

  it('rejects an unauthenticated adjustment as 400 (bad uuid) only after auth — 401 first', async () => {
    await request(server())
      .post('/api/v1/inventory/11111111-1111-1111-1111-111111111111/adjust')
      .send({ delta: 1 })
      .expect(401);
  });

  it('returns 404 for a missing depot', async () => {
    await request(server()).get('/api/v1/depots/11111111-1111-1111-1111-111111111111').expect(404);
  });

  it('rejects an invalid depot payload (400)', async () => {
    await request(server())
      .post('/api/v1/depots')
      .set(auth(headOfficeToken))
      .send({ ...depotBody, deliveryFee: -5 })
      .expect(400);
  });

  it('franchise owner sees only their own depots via /depots/mine; RBAC enforced', async () => {
    const OTHER_OWNER = '88888888-8888-4888-8888-888888888888';
    // manager provisions two depots for our owner (one later deactivated) and one for another owner
    const a = (
      await request(server())
        .post('/api/v1/depots')
        .set(auth(headOfficeToken))
        .send({ ...depotBody, ownershipType: 'WARALABA', code: 'OWN-A', ownerId: OWNER_SUB })
        .expect(201)
    ).body;
    expect(a.ownerId).toBe(OWNER_SUB);
    const b = (
      await request(server())
        .post('/api/v1/depots')
        .set(auth(headOfficeToken))
        .send({ ...depotBody, ownershipType: 'WARALABA', code: 'OWN-B', ownerId: OWNER_SUB })
        .expect(201)
    ).body;
    await request(server())
      .post('/api/v1/depots')
      .set(auth(headOfficeToken))
      .send({ ...depotBody, ownershipType: 'WARALABA', code: 'OWN-C', ownerId: OTHER_OWNER })
      .expect(201);
    // deactivate one of the owner's depots — listMine still returns it
    await request(server())
      .delete(`/api/v1/depots/${b.id}`)
      .set(auth(headOfficeToken))
      .expect(200);

    await request(server())
      .get('/api/v1/depots/mine')
      .set(auth(ownerToken))
      .expect(200)
      .expect((r) => {
        const ids = (r.body as Array<{ id: string; active: boolean }>).map((d) => d.id).sort();
        expect(ids).toEqual([a.id, b.id].sort());
        expect(r.body.some((d: { active: boolean }) => !d.active)).toBe(true);
      });

    // RBAC: staff (manager) and customer are not franchise owners
    await request(server()).get('/api/v1/depots/mine').set(auth(managerToken)).expect(403);
    await request(server()).get('/api/v1/depots/mine').set(auth(customerToken)).expect(403);
  });

  it('admin manage lists a deactivated depot that public browse hides; customer forbidden', async () => {
    const depotId = (
      await request(server())
        .post('/api/v1/depots')
        .set(auth(headOfficeToken))
        .send({ ...depotBody, code: 'MNG-01', name: 'Depot Manage' })
        .expect(201)
    ).body.id;
    const mgrAt = signStaff(Role.MANAGER, depotId);

    // deactivate (soft delete)
    await request(server()).delete(`/api/v1/depots/${depotId}`).set(auth(headOfficeToken)).expect(200);

    // public browse no longer surfaces it
    await request(server())
      .get('/api/v1/depots?search=manage')
      .expect(200)
      .expect((r) => expect(r.body.total).toBe(0));

    // DPT-1: a MANAGER responsible for no depot reads none — it used to read the network.
    await request(server())
      .get('/api/v1/depots/manage?search=manage')
      .set(auth(managerToken))
      .expect(403);

    // admin manage still returns it to its own manager (head office reopens it, below)
    await request(server())
      .get('/api/v1/depots/manage?search=manage')
      .set(auth(mgrAt))
      .expect(200)
      .expect((r) => {
        expect(r.body.total).toBe(1);
        expect(r.body.items[0].active).toBe(false);
      });

    // customer forbidden
    await request(server()).get('/api/v1/depots/manage').set(auth(customerToken)).expect(403);

    // 2026-11-20: reopening is head office's, like closing (owner decision 2026-10-15) — the
    // manager's edit route carries no `active` at all any more.
    await request(server())
      .patch(`/api/v1/depots/${depotId}`)
      .set(auth(mgrAt))
      .send({ active: true })
      .expect(400);

    // CA-2-53: reactivate carrying NO version — and that is the assertion. A one-tap flip
    // holds nobody's typing, so demanding a stamp for it only made the button 409 forever,
    // which is how a deactivated depot became one no console could revive.
    await request(server())
      .post(`/api/v1/depots/${depotId}/reactivate`)
      .set(auth(headOfficeToken))
      .expect(200)
      .expect((r) => expect(r.body.active).toBe(true));
  });

  /*
   * The other half of the same rule, and both halves are needed: with only the exemption
   * test, deleting the freshness check entirely would still be green.
   */
  it('refuses a depot edit built on a copy somebody else already replaced', async () => {
    const created = await request(server())
      .post('/api/v1/depots')
      .set(auth(headOfficeToken))
      .send({ ...depotBody, code: 'STALE-01', name: 'Depot Stale' })
      .expect(201);
    const id = created.body.id;
    const mgrAt = signStaff(Role.MANAGER, id);

    // Somebody else saves first, moving the stored version.
    await request(server())
      .patch(`/api/v1/depots/${id}`)
      .set(auth(mgrAt))
      .send({ deliveryFee: 7000, seenUpdatedAt: created.body.updatedAt })
      .expect(200);

    // Our copy is now old. The bank account on this record is where the depot is paid.
    await request(server())
      .patch(`/api/v1/depots/${id}`)
      .set(auth(mgrAt))
      .send({ paymentBankAccountNumber: '123', seenUpdatedAt: created.body.updatedAt })
      .expect(409);

    await request(server())
      .get(`/api/v1/depots/manage/${id}`)
      .set(auth(mgrAt))
      .expect(200)
      .expect((r) => {
        expect(r.body.deliveryFee).toBe(7000);
        expect(r.body.paymentBankAccountNumber).not.toBe('123');
      });
  });

  /*
   * 2026-11-21: who owns a depot is head office's, and the only route that changed it was the
   * manager's PATCH — so head office could not change an owner at all.
   */
  it('lets head office, and not the manager, set who owns a depot', async () => {
    const created = await request(server())
      .post('/api/v1/depots')
      .set(auth(headOfficeToken))
      .send({ ...depotBody, code: 'OWNERS-01', name: 'Depot Owners' })
      .expect(201);
    const id = created.body.id;
    const mgrAt = signStaff(Role.MANAGER, id);
    const owners = [
      { ownerId: OWNER_SUB, sharePct: 60, isPrimary: true },
      { ownerId: '88888888-8888-4888-8888-888888888888', sharePct: 40, isPrimary: false },
    ];
    const body = { ownershipType: 'WARALABA', owners, seenUpdatedAt: created.body.updatedAt };

    // The manager edits the depot, not who owns it — on either route.
    await request(server()).put(`/api/v1/depots/${id}/owners`).set(auth(mgrAt)).send(body).expect(403);
    await request(server()).patch(`/api/v1/depots/${id}`).set(auth(mgrAt)).send(body).expect(403);

    const set = await request(server())
      .put(`/api/v1/depots/${id}/owners`)
      .set(auth(headOfficeToken))
      .send(body)
      .expect(200);
    expect(set.body.ownershipType).toBe('WARALABA');
    expect(set.body.ownerId).toBe(OWNER_SUB);
    expect(set.body.owners).toHaveLength(2);

    // The same copy again: the first save moved the depot on.
    await request(server())
      .put(`/api/v1/depots/${id}/owners`)
      .set(auth(headOfficeToken))
      .send(body)
      .expect(409);
    // Nor may the manager turn the franchise depot HKP, which would credit nobody.
    await request(server())
      .patch(`/api/v1/depots/${id}`)
      .set(auth(mgrAt))
      .send({ ownershipType: 'HKP', seenUpdatedAt: set.body.updatedAt })
      .expect(403);

    // While revenue is still owed, head office waits (owner decision 2026-11-21).
    ledgerPending = 1;
    try {
      await request(server())
        .put(`/api/v1/depots/${id}/owners`)
        .set(auth(headOfficeToken))
        .send({ ownershipType: 'HKP', owners: [], seenUpdatedAt: set.body.updatedAt })
        .expect(409)
        .expect((r) => expect(r.body.message).toContain('belum dibukukan'));
    } finally {
      ledgerPending = 0;
    }
  });

  /*
   * AUTHZ-B1 — the by-id depot routes, from another depot's manager.
   *
   * `DepotScopeGuard` only ever reads a parameter called `depotId`/`depotIds`. These four
   * routes called theirs `:id`, so the guard saw nothing to check and `depotAdmin`
   * (MANAGER + SUPER_ADMIN, and MANAGER is depot-scoped) could rewrite the bank account and
   * QRIS of every depot in the network. Rename the params back to `:id` and every
   * expectation below flips from 403 to 200 — which is the point of the test.
   *
   * `manage/:depotId` is in here too and is the read half: `depotDirectory` includes
   * KEPALA_DEPOT, and that record carries `paymentBankAccountNumber`.
   */
  it('refuses the by-id depot routes to a manager of another depot (AUTHZ-B1)', async () => {
    const mineRow = (
      await request(server())
        .post('/api/v1/depots')
        .set(auth(headOfficeToken))
        .send({ ...depotBody, code: 'SCOPE-A', name: 'Depot Scope A' })
        .expect(201)
    ).body;
    const mine = mineRow.id;
    const theirs = (
      await request(server())
        .post('/api/v1/depots')
        .set(auth(headOfficeToken))
        .send({ ...depotBody, code: 'SCOPE-B', name: 'Depot Scope B' })
        .expect(201)
    ).body.id;

    const mgrAtMine = signStaff(Role.MANAGER, mine);
    const headAtMine = signStaff(Role.KEPALA_DEPOT, mine);

    // Own depot: unchanged, all four still work.
    await request(server())
      .patch(`/api/v1/depots/${mine}`)
      .set(auth(mgrAtMine))
      .send({ deliveryFee: 6000, seenUpdatedAt: mineRow.updatedAt })
      .expect(200);
    await request(server())
      .get(`/api/v1/depots/manage/${mine}`)
      .set(auth(headAtMine))
      .expect(200)
      .expect((r) => expect(r.body.id).toBe(mine));

    // Another depot: refused before the service ever loads the row.
    await request(server())
      .patch(`/api/v1/depots/${theirs}`)
      .set(auth(mgrAtMine))
      .send({ paymentBankAccountNumber: '000' })
      .expect(403);
    await request(server())
      .post(`/api/v1/depots/${theirs}/qris`)
      .set(auth(mgrAtMine))
      .attach('file', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'qris.jpg')
      .expect(403);
    await request(server()).delete(`/api/v1/depots/${theirs}`).set(auth(mgrAtMine)).expect(403);
    await request(server())
      .get(`/api/v1/depots/manage/${theirs}`)
      .set(auth(headAtMine))
      .expect(403);

    // And the write never landed. Read it back as head office, which is not depot-scoped.
    await request(server())
      .get(`/api/v1/depots/manage/${theirs}`)
      .set(auth(signStaff(Role.HEAD_OFFICE)))
      .expect(200)
      .expect((r) => expect(r.body.paymentBankAccountNumber).toBeNull());
  });
});
