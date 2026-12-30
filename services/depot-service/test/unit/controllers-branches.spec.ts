import {
  BadRequestException,
  ForbiddenException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';

import {
  AuthenticatedUser,
  CAPABILITY_KEY,
  IS_PUBLIC_KEY,
  ROLES_KEY,
  Role,
  SettingsCache,
} from '@hydromart/platform';

import { DepotConfigService } from '../../src/config/depot-config.service';
import { PublicDepotView } from '../../src/modules/dto/depot.dto';
import { StockTransferController } from '../../src/modules/stock-transfer.controller';
import { ApprovalController } from '../../src/modules/approval.controller';
import { CashbookController } from '../../src/modules/cashbook.controller';
import { CashierShiftController } from '../../src/modules/cashier-shift.controller';
import { DisputeController } from '../../src/modules/dispute.controller';
import { DepotTargetController } from '../../src/modules/depot-target.controller';
import { DepotTargetInternalController } from '../../src/modules/depot-target-internal.controller';
import { DepotController } from '../../src/modules/depot.controller';
import { DriverGallonReturnController } from '../../src/modules/driver-gallon-return.controller';
import { FranchiseApplicationController } from '../../src/modules/franchise-application.controller';
import { PRIVACY_POLICY_VERSION } from '../../src/domain/franchise-application';
import { GallonIssueController } from '../../src/modules/gallon-issue.controller';
import { GallonNetworkController } from '../../src/modules/gallon-network.controller';
import { GallonReturnController } from '../../src/modules/gallon-return.controller';
import { HandoverController } from '../../src/modules/handover.controller';
import { HierarchyController } from '../../src/modules/hierarchy.controller';
import { HuddleController } from '../../src/modules/huddle.controller';
import { IncidentController } from '../../src/modules/incident.controller';
import {
  DepotInventoryController,
  InventoryController,
} from '../../src/modules/inventory.controller';
import { MaintenanceController } from '../../src/modules/maintenance.controller';
import {
  DepotPriceOverrideController,
  PriceOverrideController,
} from '../../src/modules/price-override.controller';
import { PricingController } from '../../src/modules/pricing.controller';
import { PurchaseOrderController } from '../../src/modules/purchase-order.controller';
import { RosterController } from '../../src/modules/roster.controller';
import { SubscriptionController } from '../../src/modules/subscription.controller';
import { SupplierController } from '../../src/modules/supplier.controller';
import { WholesaleTierController } from '../../src/modules/wholesale-tier.controller';

// Delegate-assert coverage for every thin depot-service controller: each handler forwards to
// its application service and applies the small ?? default / new Date() branches. Fakes are
// plain jest.fn() objects; a non-depot-locked user makes assertDepotAccess/Ownership a no-op.

const DEPOT = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const user = { sub: 'user-1', role: Role.SUPER_ADMIN, depotId: null } as AuthenticatedUser;
const ISO = '2026-07-01T00:00:00.000Z';

/**
 * CA-2-54 — stock moving between two depots.
 *
 * Each route hands the CALLER to the service, not just an id: the scope for each act is a
 * different depot — the sender for `send` and `cancel`, the receiver for `receive` — and
 * only the service knows which, because only it has read the transfer.
 */
describe('StockTransferController', () => {
  const svc = { list: jest.fn(), send: jest.fn(), receive: jest.fn(), cancel: jest.fn() };
  const c = new StockTransferController(svc as never);
  beforeEach(() => jest.clearAllMocks());

  it('lists one direction of one depot', async () => {
    await c.list({ depotId: DEPOT, direction: 'in', limit: 50 } as never, user);
    expect(svc.list).toHaveBeenCalledWith(user, DEPOT, 'in', undefined, 50);
  });

  it('passes a status filter through when the queue is narrowed', async () => {
    await c.list({ depotId: DEPOT, direction: 'out', status: 'SENT', limit: 10 } as never, user);
    expect(svc.list).toHaveBeenCalledWith(user, DEPOT, 'out', 'SENT', 10);
  });

  it('sends, receives and cancels as the signed-in staff member', async () => {
    const dto = { fromDepotId: DEPOT, toDepotId: 'depot-b', productId: 'p1', quantity: 5 };
    await c.send(dto as never, user);
    expect(svc.send).toHaveBeenCalledWith(user, 'user-1', dto);

    await c.receive('trf-1', user);
    expect(svc.receive).toHaveBeenCalledWith(user, 'user-1', 'trf-1');

    await c.cancel('trf-1', { reason: 'Motor mogok' } as never, user);
    expect(svc.cancel).toHaveBeenCalledWith(user, 'user-1', 'trf-1', 'Motor mogok');
  });
});

describe('ApprovalController', () => {
  const svc = {
    create: jest.fn(),
    list: jest.fn(),
    counts: jest.fn(),
    get: jest.fn(),
    decide: jest.fn(),
  };
  const c = new ApprovalController(svc as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  it('creates with and without optional subjectRef', async () => {
    await c.create(
      { depotId: DEPOT, type: 'T', title: 'x', amountIdr: 1, payload: {} } as never,
      user,
    );
    expect(svc.create).toHaveBeenCalledWith(
      expect.objectContaining({ subjectRef: null }),
      'user-1',
    );
    await c.create(
      {
        depotId: DEPOT,
        type: 'T',
        title: 'x',
        subjectRef: 'r',
        amountIdr: 1,
        payload: {},
      } as never,
      user,
    );
    expect(svc.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ subjectRef: 'r' }),
      'user-1',
    );
  });

  it('lists, counts, gets and decides', async () => {
    await c.list({ depotId: DEPOT, status: 'PENDING' } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT, 'PENDING');
    await c.counts({ depotId: DEPOT } as never);
    expect(svc.counts).toHaveBeenCalledWith(DEPOT);
    await c.get(ID, user);
    expect(svc.get).toHaveBeenCalledWith(ID);
    await c.decide(ID, { decision: 'APPROVE' } as never, user);
    expect(svc.decide).toHaveBeenLastCalledWith(ID, 'APPROVE', null, 'user-1', false);
    await c.decide(ID, { decision: 'HOLD', note: 'n' } as never, user);
    expect(svc.decide).toHaveBeenLastCalledWith(ID, 'HOLD', 'n', 'user-1', false);
  });
});

describe('CashierShiftController', () => {
  const svc = {
    open: jest.fn(),
    current: jest.fn(),
    list: jest.fn(),
    close: jest.fn(),
    outstandingLiabilities: jest.fn(),
    settleLiability: jest.fn(),
    varianceInWindow: jest.fn().mockResolvedValue({ shifts: 1 }),
  };
  const c = new CashierShiftController(svc as never);
  beforeEach(() => jest.clearAllMocks());

  it('variance reads the window as instants (HD-6 H2)', async () => {
    await expect(
      c.variance({ depotId: DEPOT, from: '2026-10-31T17:00:00.000Z', to: '2026-11-30T17:00:00.000Z' } as never),
    ).resolves.toEqual({ shifts: 1 });
    expect(svc.varianceInWindow).toHaveBeenCalledWith(DEPOT, new Date('2026-10-31T17:00:00.000Z'), new Date('2026-11-30T17:00:00.000Z'));
  });

  // The token has no display name: the service looks the account's up. The fallback the
  // controller hands it prints on a customer's receipt, so it never carries the whole number.
  it('opens with a fallback name that hides the caller phone', async () => {
    await c.open(
      { depotId: DEPOT, openingFloat: 100 } as never,
      {
        sub: 'user-1',
        phone: '+6281234565678',
      } as never,
    );
    expect(svc.open).toHaveBeenCalledWith(
      { depotId: DEPOT, openingFloat: 100 },
      { id: 'user-1', name: '0812****5678' },
    );
    await c.open(
      { depotId: DEPOT, openingFloat: 100 } as never,
      {
        sub: 'user-1',
        phone: null,
      } as never,
    );
    expect(svc.open).toHaveBeenLastCalledWith(expect.anything(), { id: 'user-1', name: 'Kasir' });
  });

  it('asks for the caller own shift, never the depot at large', async () => {
    await c.current({ depotId: DEPOT } as never, { sub: 'user-1' } as never);
    expect(svc.current).toHaveBeenCalledWith(DEPOT, 'user-1');
  });

  // DEP-05 follow-up: settling a cashier shortfall is a finance act, not the cashier's own.
  it('lets a manager list and settle liabilities, and refuses a cashier', async () => {
    const manager = { sub: 'mgr-1', role: 'MANAGER' } as never;
    const cashier = { sub: 'c-1', role: 'STAFF_DEPOT' } as never;
    await c.liabilities({ depotId: DEPOT } as never, manager);
    expect(svc.outstandingLiabilities).toHaveBeenCalledWith(DEPOT, manager);
    await c.settleLiability(ID, { note: 'lunas' } as never, manager);
    expect(svc.settleLiability).toHaveBeenCalledWith(ID, 'lunas', { id: 'mgr-1' }, manager);

    expect(() => c.liabilities({ depotId: DEPOT } as never, cashier)).toThrow();
    expect(() => c.settleLiability(ID, { note: 'x' } as never, cashier)).toThrow();
  });

  it('lists the depot shifts', async () => {
    await c.list({ depotId: DEPOT } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT);
  });

  // A cashier closes their own drawer. Closing somebody else's is a finance act, and
  // KEPALA_DEPOT deliberately does NOT get it: they stand at the same till, so letting
  // them settle a colleague's drawer would put the count and the cash in one pair of hands.
  it('grants close-anyone only to depot finance roles', async () => {
    const manager = { sub: 'u1', role: 'MANAGER' } as never;
    await c.close(ID, { countedCash: 1 } as never, manager);
    // AUTHZ-A4: the caller rides along as a fourth argument so the service can refuse a
    // shift at a depot that is not theirs — `canCloseAnyShift` says WHOSE drawer, not WHICH
    // depot's, and only one of those two questions used to be asked.
    expect(svc.close).toHaveBeenLastCalledWith(
      ID,
      { countedCash: 1 },
      { id: 'u1', canCloseAnyShift: true },
      manager,
    );
    const head = { sub: 'u2', role: 'KEPALA_DEPOT' } as never;
    await c.close(ID, { countedCash: 1 } as never, head);
    expect(svc.close).toHaveBeenLastCalledWith(
      ID,
      { countedCash: 1 },
      { id: 'u2', canCloseAnyShift: false },
      head,
    );
  });
});

describe('CashbookController', () => {
  const svc = { list: jest.fn(), record: jest.fn(), reverse: jest.fn(), get: jest.fn() };
  const costs = { costsInRange: jest.fn().mockResolvedValue({ cogsIdr: 0, opexIdr: 0 }) };
  const cashDay = { day: jest.fn().mockResolvedValue({ depotId: DEPOT, date: '2026-12-30' }) };
  const c = new CashbookController(svc as never, costs as never, cashDay as never);
  beforeEach(() => jest.clearAllMocks());

  it('reads the cash day of the depot and the date that were asked for', async () => {
    await expect(c.day({ depotId: DEPOT, date: '2026-12-30' } as never)).resolves.toEqual({
      depotId: DEPOT,
      date: '2026-12-30',
    });
    // No `fees` on the query: courier ongkir is not counted, as the screen that is live expects.
    expect(cashDay.day).toHaveBeenCalledWith(DEPOT, '2026-12-30', false);
  });

  // Owner decision 2026-12-30: the screen that knows about ongkir asks for it with `fees=1`.
  it('counts courier ongkir only when the query asks for it', async () => {
    await c.day({ depotId: DEPOT, date: '2026-12-30', fees: '1' } as never);
    expect(cashDay.day).toHaveBeenCalledWith(DEPOT, '2026-12-30', true);
  });

  // S2: the cost side of the monthly review, read service-to-service.
  it('parses both bounds for the internal depot-costs read', async () => {
    await c.depotCosts({ depotId: DEPOT, from: ISO, to: ISO } as never);
    expect(costs.costsInRange).toHaveBeenCalledWith(DEPOT, new Date(ISO), new Date(ISO));
  });

  it('lists with and without a date window', async () => {
    await c.list({ depotId: DEPOT } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT, { from: undefined, to: undefined });
    await c.list({ depotId: DEPOT, from: ISO, to: ISO } as never);
    expect(svc.list).toHaveBeenLastCalledWith(DEPOT, { from: new Date(ISO), to: new Date(ISO) });
  });

  /*
   * CA-2-22: a correction is a POST that CREATES the opposite leg, not a PATCH. The reason
   * is the only thing the caller supplies — amount, direction and depot all come from the
   * entry being cancelled, so a "correction" cannot quietly post a different number.
   */
  it('passes only the id, the reason and the actor to a correction', async () => {
    svc.get.mockResolvedValue({ id: ID, depotId: DEPOT });
    await c.reverse(ID, { reason: 'salah ketik' } as never, user);
    expect(svc.reverse).toHaveBeenCalledWith(ID, 'salah ketik', 'user-1');
  });

  /*
   * AUTHZ-B2, and a hole this route shipped with for exactly one CI run: `depotFinance`
   * reaches several depot-scoped roles and `:id` is invisible to DepotScopeGuard, so a
   * finance user at depot A could correct depot B's cashbook — write access to another
   * depot's money, through the route added to FIX a money bug.
   */
  it("refuses to correct another depot's entry", async () => {
    svc.get.mockResolvedValue({ id: ID, depotId: '99999999-9999-4999-8999-999999999999' });
    await expect(
      c.reverse(
        ID,
        { reason: 'x' } as never,
        {
          sub: 'user-2',
          // MANAGER holds `depotFinance` and IS depot-scoped — the shape the guard exists for.
          role: Role.MANAGER,
          depotId: DEPOT,
        } as never,
      ),
    ).rejects.toBeTruthy();
    expect(svc.reverse).not.toHaveBeenCalled();
  });

  it('records with and without occurredAt', async () => {
    await c.record(
      { depotId: DEPOT, direction: 'IN', category: 'C', label: 'l', amountIdr: 1 } as never,
      user,
    );
    expect(svc.record).toHaveBeenCalledWith(
      expect.objectContaining({ occurredAt: undefined }),
      'user-1',
    );
    await c.record(
      {
        depotId: DEPOT,
        direction: 'IN',
        category: 'C',
        label: 'l',
        amountIdr: 1,
        occurredAt: ISO,
      } as never,
      user,
    );
    expect(svc.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ occurredAt: new Date(ISO) }),
      'user-1',
    );
  });
});

describe('DisputeController', () => {
  const svc = {
    raise: jest.fn(),
    list: jest.fn(),
    get: jest.fn(),
    resolve: jest.fn(),
    erasePerson: jest.fn(),
  };
  const c = new DisputeController(svc as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  // DPT-2: the internal erasure route, with and without the number an incident keys on.
  it('passes the erasure subject through, defaulting a missing phone to null', async () => {
    svc.erasePerson.mockResolvedValue({ erased: 3 });
    await expect(
      c.pdpAnonymise({ customerId: 'cust-1', phone: '+628123' } as never),
    ).resolves.toEqual({ erased: 3 });
    expect(svc.erasePerson).toHaveBeenCalledWith('cust-1', '+628123');
    await c.pdpAnonymise({ customerId: 'cust-1' } as never);
    expect(svc.erasePerson).toHaveBeenLastCalledWith('cust-1', null);
  });

  it('raises with and without courierName, lists and resolves', async () => {
    await c.raise(
      {
        depotId: DEPOT,
        orderRef: 'o',
        customerName: 'c',
        category: 'x',
        description: 'd',
        amountIdr: 1,
      } as never,
      user,
    );
    expect(svc.raise).toHaveBeenCalledWith(
      expect.objectContaining({ courierName: null }),
      'user-1',
    );
    await c.raise(
      {
        depotId: DEPOT,
        orderRef: 'o',
        customerName: 'c',
        category: 'x',
        description: 'd',
        amountIdr: 1,
        courierName: 'k',
      } as never,
      user,
    );
    expect(svc.raise).toHaveBeenLastCalledWith(
      expect.objectContaining({ courierName: 'k' }),
      'user-1',
    );
    await c.list({ depotId: DEPOT, status: 'OPEN' } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT, 'OPEN');
    // CA-2-39: the manager's own bearer rides along, so `Can('refundIssue')` applies to
    // them and the queued refund is attributed to them rather than to a service key.
    await c.resolve(ID, { resolution: 'REFUND' } as never, user, 'Bearer t');
    expect(svc.resolve).toHaveBeenLastCalledWith(ID, 'REFUND', null, 'user-1', 'Bearer t');
    await c.resolve(ID, { resolution: 'REFUND', resolutionNote: 'n' } as never, user, 'Bearer t');
    expect(svc.resolve).toHaveBeenLastCalledWith(ID, 'REFUND', 'n', 'user-1', 'Bearer t');
    // Absent header: the service refuses rather than issuing the refund as somebody else.
    await c.resolve(ID, { resolution: 'REFUND' } as never, user);
    expect(svc.resolve).toHaveBeenLastCalledWith(ID, 'REFUND', null, 'user-1', '');
  });
});

describe('DriverGallonReturnController', () => {
  const svc = { recordFromCourier: jest.fn() };
  const c = new DriverGallonReturnController(svc as never);
  beforeEach(() => jest.clearAllMocks());

  it('records with and without optional customerId/note', async () => {
    await c.record({ depotId: DEPOT, orderId: 'o', quantity: 2, condition: 'GOOD' } as never, user);
    expect(svc.recordFromCourier).toHaveBeenCalledWith(
      DEPOT,
      expect.objectContaining({ customerId: null, note: null }),
      'user-1',
    );
    await c.record(
      {
        depotId: DEPOT,
        orderId: 'o',
        customerId: 'cu',
        quantity: 2,
        condition: 'GOOD',
        note: 'n',
      } as never,
      user,
    );
    expect(svc.recordFromCourier).toHaveBeenLastCalledWith(
      DEPOT,
      expect.objectContaining({ customerId: 'cu', note: 'n' }),
      'user-1',
    );
  });
});

describe('FranchiseApplicationController', () => {
  const svc = {
    list: jest.fn(),
    get: jest.fn(),
    patch: jest.fn(),
    approve: jest.fn(),
    reject: jest.fn(),
    create: jest.fn(),
    purgeRejectedOlderThan: jest.fn(),
    summary: jest.fn(),
  };
  const leadForm = { franchiseLeadFormUrl: null as string | null };
  const c = new FranchiseApplicationController(svc as never, leadForm as never);
  beforeEach(() => jest.clearAllMocks());

  // HD-22: the public route /waralaba reads to know whether the AI web form took over.
  it('tells the apps where the partner form lives, or null when the cutover is off', () => {
    expect(c.leadForm()).toEqual({ url: null });
    leadForm.franchiseLeadFormUrl = 'https://ai.example.test/daftar-mitra';
    expect(c.leadForm()).toEqual({ url: 'https://ai.example.test/daftar-mitra' });
  });

  const submission = {
    applicantName: 'Budi Santoso',
    applicantPhone: '+628123456789',
    proposedCode: ' bdg-02 ',
    proposedName: 'Depot Buah Batu',
    city: 'Bandung',
    province: 'Jawa Barat',
    lat: -6.9421,
    lng: 107.6386,
    investmentAmount: 150_000_000,
    projectedMonthlyRevenue: 45_000_000,
  };

  it('answers the AI read API summary for the window as instants', async () => {
    svc.summary.mockResolvedValue({ total: 2, byStage: {} });
    expect(await c.summary({ from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' })).toEqual({ total: 2, byStage: {} });
    expect(svc.summary).toHaveBeenCalledWith(new Date('2026-11-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'));
  });

  // UAT-M14-06: a prospective partner had no way to apply — the queue was HQ-only.
  it('accepts a public submission, normalising the proposed code', async () => {
    svc.create.mockResolvedValue({
      id: ID,
      proposedCode: 'BDG-02',
      proposedName: 'Depot Buah Batu',
      submittedAt: new Date('2026-07-27T00:00:00Z'),
      stage: 'PENDING',
      checklist: {},
    });
    await c.submit(submission as never);
    expect(svc.create).toHaveBeenCalledWith(
      expect.objectContaining({ proposedCode: 'BDG-02', stage: 'PENDING' }),
    );
  });

  // HD-8: which privacy text the box agreed to, and where the applicant came from.
  it('stamps the privacy version in force and keeps both campaign codes', async () => {
    svc.create.mockResolvedValue({ id: ID, proposedCode: 'BDG-02', submittedAt: new Date() });
    await c.submit({
      ...submission,
      firstSource: 'pameran-jakarta-2027',
      lastSource: 'meta-iklan',
    } as never);
    expect(svc.create).toHaveBeenCalledWith(
      expect.objectContaining({
        firstSource: 'pameran-jakarta-2027',
        lastSource: 'meta-iklan',
        privacyConsentVersion: PRIVACY_POLICY_VERSION,
      }),
    );
  });

  it('records no source when no coded link was followed, and one code as both', async () => {
    svc.create.mockResolvedValue({ id: ID, proposedCode: 'BDG-02', submittedAt: new Date() });
    await c.submit(submission as never);
    expect(svc.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ firstSource: null, lastSource: null }),
    );
    await c.submit({ ...submission, lastSource: 'qr-depot' } as never);
    expect(svc.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ firstSource: 'qr-depot', lastSource: 'qr-depot' }),
    );
    await c.submit({ ...submission, firstSource: 'qr-depot' } as never);
    expect(svc.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ firstSource: 'qr-depot', lastSource: 'qr-depot' }),
    );
  });

  // Nobody submits themselves pre-verified, and nobody reads the pipeline anonymously.
  it('forces a fresh PENDING checklist and returns a receipt, not the record', async () => {
    svc.create.mockResolvedValue({
      id: ID,
      proposedCode: 'BDG-02',
      proposedName: 'Depot Buah Batu',
      submittedAt: new Date('2026-07-27T00:00:00Z'),
      stage: 'PENDING',
      checklist: { ktpNpwp: 'VERIFIED' },
    });
    const out = await c.submit({
      ...submission,
      stage: 'APPROVED',
      checklist: { ktpNpwp: 'VERIFIED' },
    } as never);
    const sent = svc.create.mock.calls[0][0];
    expect(sent.stage).toBe('PENDING');
    expect(Object.values(sent.checklist)).toEqual(['PENDING', 'PENDING', 'PENDING', 'PENDING']);
    expect(Object.keys(out).sort()).toEqual(['id', 'proposedCode', 'proposedName', 'submittedAt']);
  });

  it('lists with defaults and explicit paging', async () => {
    await c.list({} as never);
    expect(svc.list).toHaveBeenCalledWith({ page: 1, limit: 20, stage: undefined });
    await c.list({ page: 3, limit: 5, stage: 'DOCS' } as never);
    expect(svc.list).toHaveBeenLastCalledWith({ page: 3, limit: 5, stage: 'DOCS' });
  });

  it('gets, patches, approves and rejects', async () => {
    await c.get(ID);
    expect(svc.get).toHaveBeenCalledWith(ID);
    await c.patch(ID, { stage: 'DOCS', checklist: {} } as never);
    expect(svc.patch).toHaveBeenCalledWith(ID, { stage: 'DOCS', checklist: {} });
    const hq = { sub: 'hq-1', role: 'HEAD_OFFICE' } as never;
    await c.approve(ID, hq, { reason: 'lengkap' });
    expect(svc.approve).toHaveBeenCalledWith(ID, 'hq-1', 'lengkap');
    await c.reject(ID, hq, { reason: 'dokumen palsu' });
    expect(svc.reject).toHaveBeenCalledWith(ID, 'hq-1', 'dokumen palsu');
  });
  /*
   * D6: rejected applications are purged at 24 months. Internal-key only — the caller is a
   * scheduled sweep with no token, the same door every other retention job uses.
   */
  it('hands the purge cutoff through as a Date, not a string', async () => {
    svc.purgeRejectedOlderThan.mockResolvedValue({ deleted: 4 });
    const cutoff = '2024-09-02T00:00:00.000Z';

    await c.purgeRejected({ cutoff } as never);

    const passed = svc.purgeRejectedOlderThan.mock.calls[0][0];
    expect(passed).toBeInstanceOf(Date);
    expect(passed.toISOString()).toBe(cutoff);
  });
});

describe('GallonIssueController', () => {
  const issues = {
    record: jest.fn(),
    recordFromOrder: jest.fn(),
    summary: jest.fn(),
    list: jest.fn(),
  };
  const depots = { get: jest.fn() };
  const returns = { recordFromCounter: jest.fn(), reverseOrder: jest.fn() };
  const c = new GallonIssueController(issues as never, depots as never, returns as never);
  beforeEach(() => {
    jest.clearAllMocks();
    depots.get.mockResolvedValue({ ownerId: null });
  });

  it('records with and without optional fields', async () => {
    await c.record(DEPOT, { quantity: 2, depositHeld: 1 } as never, user);
    expect(issues.record).toHaveBeenCalledWith(
      DEPOT,
      expect.objectContaining({ customerId: null, note: null }),
      'user-1',
    );
    await c.record(
      DEPOT,
      { customerId: 'cu', quantity: 2, depositHeld: 1, note: 'n' } as never,
      user,
    );
    expect(issues.record).toHaveBeenLastCalledWith(
      DEPOT,
      expect.objectContaining({ customerId: 'cu', note: 'n' }),
      'user-1',
    );
  });

  // I1: the fulfilment route. No user token and no capability — the caller is order-service
  // delivering its own completion outbox — and no money in the body, because the deposit is
  // derived at the depot from its own rate.
  it('books a fulfilment issue with and without a named customer (I1)', async () => {
    await c.recordFromOrder(DEPOT, { orderId: 'o-1', quantity: 2 } as never);
    expect(issues.recordFromOrder).toHaveBeenCalledWith(
      DEPOT,
      { orderId: 'o-1', customerId: null, quantity: 2 },
      'order-service',
    );
    await c.recordFromOrder(DEPOT, { orderId: 'o-2', customerId: 'cu', quantity: 3 } as never);
    expect(issues.recordFromOrder).toHaveBeenLastCalledWith(
      DEPOT,
      { orderId: 'o-2', customerId: 'cu', quantity: 3 },
      'order-service',
    );
  });

  // HD-6 (#24-A): the empty a refill buyer hands over rides on the same call and is booked
  // as a return AFTER the issue; a new-gallon sale (nothing handed over) books no return.
  it('books the counter refill empties as a return, capped at the gallons sold (HD-6)', async () => {
    await c.recordFromOrder(DEPOT, { orderId: 'o-3', quantity: 2 } as never);
    await c.recordFromOrder(DEPOT, { orderId: 'o-3', quantity: 2, emptiesReturned: 0 } as never);
    expect(returns.recordFromCounter).not.toHaveBeenCalled();
    await c.recordFromOrder(DEPOT, {
      orderId: 'o-4',
      customerId: 'cu',
      quantity: 2,
      emptiesReturned: 5,
    } as never);
    expect(returns.recordFromCounter).toHaveBeenCalledWith(
      DEPOT,
      { orderId: 'o-4', customerId: 'cu', quantity: 2 },
      'order-service',
    );
    await c.recordFromOrder(DEPOT, { orderId: 'o-5', quantity: 3, emptiesReturned: 1 } as never);
    expect(returns.recordFromCounter).toHaveBeenLastCalledWith(
      DEPOT,
      { orderId: 'o-5', customerId: null, quantity: 1 },
      'order-service',
    );
  });

  it('reverses a voided counter sale through the return service (HD-6)', async () => {
    returns.reverseOrder.mockResolvedValue({ reversedIssue: true, reversedReturn: false });
    await expect(c.voidOrder(DEPOT, { orderId: 'o-9' } as never)).resolves.toEqual({
      reversedIssue: true,
      reversedReturn: false,
    });
    expect(returns.reverseOrder).toHaveBeenCalledWith(DEPOT, 'o-9', 'order-service');
  });

  it('summarizes and lists with default and explicit paging', async () => {
    await c.summary(DEPOT, user);
    expect(issues.summary).toHaveBeenCalledWith(DEPOT);
    await c.list(DEPOT, {} as never, user);
    expect(issues.list).toHaveBeenCalledWith(DEPOT, 1, 20);
    await c.list(DEPOT, { page: 2, limit: 5 } as never, user);
    expect(issues.list).toHaveBeenLastCalledWith(DEPOT, 2, 5);
  });
});

describe('GallonNetworkController', () => {
  const gallon = {
    outstanding: jest.fn(),
    perCustomer: jest.fn(),
    forCustomer: jest.fn(),
    customerLedger: jest.fn(),
    gallonsInRange: jest.fn(),
  };
  const depots = { listMine: jest.fn() };
  const reminders = { sweep: jest.fn() };
  const c = new GallonNetworkController(gallon as never, depots as never, reminders as never);
  const CUSTOMER = '22222222-2222-4222-8222-222222222222';
  beforeEach(() => {
    jest.clearAllMocks();
    gallon.outstanding.mockResolvedValue([{ depotId: DEPOT }, { depotId: 'other' }]);
    gallon.perCustomer.mockResolvedValue([]);
    gallon.gallonsInRange.mockResolvedValue({ gallons: 0, damaged: 0 });
    gallon.customerLedger.mockResolvedValue([]);
  });

  // I5: the mirror read, for the customer's OWN screen. The customer id comes from the
  // caller's verified session, never off the browser — the guard here is the internal key.
  it('passes the customer id straight through to the per-depot deposit read (I5)', async () => {
    gallon.forCustomer.mockResolvedValue([]);
    await expect(c.forCustomer(CUSTOMER)).resolves.toEqual([]);
    expect(gallon.forCustomer).toHaveBeenCalledWith(CUSTOMER);
  });

  it('passes both ids straight through to the customer ledger', async () => {
    await expect(c.customerLedger(DEPOT, CUSTOMER)).resolves.toEqual([]);
    expect(gallon.customerLedger).toHaveBeenCalledWith(DEPOT, CUSTOMER);
  });

  // J-2: the per-customer read customer-service calls over the internal key. No depot
  // filtering here — the caller names one depot and the guard is the key itself.
  it('passes the depot straight through to the per-customer ledger', async () => {
    await expect(c.perCustomer(DEPOT)).resolves.toEqual([]);
    expect(gallon.perCustomer).toHaveBeenCalledWith(DEPOT);
  });

  // The scheduler's morning round: the route only starts the sweep and hands back its counters
  // unchanged — the scheduler's heartbeat reads `ok` off that body.
  it('runs the overdue-gallon reminder sweep and returns its result untouched', async () => {
    const result = { attempted: 3, sent: 2, skipped: 1, failed: 0, capped: false, ok: true };
    reminders.sweep.mockResolvedValue(result);
    await expect(c.overdueReminders()).resolves.toBe(result);
    expect(reminders.sweep).toHaveBeenCalledTimes(1);
  });

  // S2: the daily report's returned/damaged columns. The window is parsed here and the
  // depot comes off the same DTO — one query object, so a caller cannot name one depot in
  // the path and another in the body.
  it('parses the window and forwards the depot for the daily returns read', async () => {
    const from = '2026-07-14T17:00:00.000Z';
    const to = '2026-07-15T17:00:00.000Z';
    await expect(c.returnsInRange({ depotId: DEPOT, from, to } as never)).resolves.toEqual({
      gallons: 0,
      damaged: 0,
    });
    expect(gallon.gallonsInRange).toHaveBeenCalledWith(DEPOT, new Date(from), new Date(to));
  });

  it('returns the full network rollup for HQ roles', async () => {
    const rows = await c.outstanding(user);
    expect(rows).toHaveLength(2);
    expect(depots.listMine).not.toHaveBeenCalled();
  });

  it('filters to owned depots for a franchise owner', async () => {
    depots.listMine.mockResolvedValue([{ id: DEPOT }]);
    const owner = { sub: 'o1', role: Role.FRANCHISE_OWNER } as AuthenticatedUser;
    const rows = await c.outstanding(owner);
    expect(rows).toEqual([{ depotId: DEPOT }]);
  });

  // W1B-34: only FRANCHISE_OWNER was filtered; every other depot role on returnsReadFinance
  // (kepala, manager, supervisors) got the whole network and the web filtered it for show.
  it.each([Role.KEPALA_DEPOT, Role.MANAGER, Role.SUPERVISOR, Role.ASSISTANT_SUPERVISOR])(
    'limits %s to the depots in their scope',
    async (role) => {
      const scoped = { sub: 'u1', role, depotId: DEPOT, depotIds: [DEPOT] } as unknown as AuthenticatedUser;
      await expect(c.outstanding(scoped)).resolves.toEqual([{ depotId: DEPOT }]);
    },
  );

  it('refuses (403), never widens to the network, for a scoped role with no depots', async () => {
    const none = { sub: 'u1', role: Role.MANAGER, depotId: null, depotIds: [] } as unknown as AuthenticatedUser;
    await expect(c.outstanding(none)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('GallonReturnController', () => {
  const returns = { record: jest.fn(), summary: jest.fn(), list: jest.fn() };
  const depots = { get: jest.fn() };
  const c = new GallonReturnController(returns as never, depots as never);
  beforeEach(() => {
    jest.clearAllMocks();
    depots.get.mockResolvedValue({ ownerId: null });
  });

  it('records with and without optional fields', async () => {
    await c.record(DEPOT, { quantity: 2, condition: 'GOOD', depositRefunded: 1 } as never, user);
    expect(returns.record).toHaveBeenCalledWith(
      DEPOT,
      expect.objectContaining({ customerId: null, note: null }),
      'user-1',
    );
    await c.record(
      DEPOT,
      { customerId: 'cu', quantity: 2, condition: 'GOOD', depositRefunded: 1, note: 'n' } as never,
      user,
    );
    expect(returns.record).toHaveBeenLastCalledWith(
      DEPOT,
      expect.objectContaining({ customerId: 'cu', note: 'n' }),
      'user-1',
    );
  });

  it('summarizes and lists with default and explicit paging', async () => {
    await c.summary(DEPOT, user);
    expect(returns.summary).toHaveBeenCalledWith(DEPOT);
    await c.list(DEPOT, {} as never, user);
    expect(returns.list).toHaveBeenCalledWith(DEPOT, 1, 20);
    await c.list(DEPOT, { page: 2, limit: 5 } as never, user);
    expect(returns.list).toHaveBeenLastCalledWith(DEPOT, 2, 5);
  });
});

describe('HandoverController', () => {
  const svc = { record: jest.fn(), list: jest.fn(), get: jest.fn(), sign: jest.fn() };
  const c = new HandoverController(svc as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  it('records with and without note, lists and signs', async () => {
    await c.record(
      {
        depotId: DEPOT,
        fromShift: 'A',
        toShift: 'B',
        fromStaff: 'x',
        toStaff: 'y',
        items: [],
      } as never,
      user,
    );
    expect(svc.record).toHaveBeenCalledWith(expect.objectContaining({ note: null }), 'user-1');
    await c.record(
      {
        depotId: DEPOT,
        fromShift: 'A',
        toShift: 'B',
        fromStaff: 'x',
        toStaff: 'y',
        items: [],
        note: 'n',
      } as never,
      user,
    );
    expect(svc.record).toHaveBeenLastCalledWith(expect.objectContaining({ note: 'n' }), 'user-1');
    await c.list({ depotId: DEPOT } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT);
    await c.sign(ID, user);
    expect(svc.sign).toHaveBeenCalledWith(ID);
  });
});

describe('HuddleController', () => {
  const svc = { getForWeek: jest.fn(), list: jest.fn(), record: jest.fn() };
  const c = new HuddleController(svc as never);
  beforeEach(() => jest.clearAllMocks());

  it('lists by week or all, and upserts with/without attendance', async () => {
    await c.list({ depotId: DEPOT, weekStart: '2026-07-14' } as never);
    expect(svc.getForWeek).toHaveBeenCalledWith(DEPOT, '2026-07-14');
    await c.list({ depotId: DEPOT } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT);
    await c.upsert(
      { depotId: DEPOT, weekStart: '2026-07-14', agenda: 'a', actionItems: [] } as never,
      user,
    );
    // CA-2-53: the version travels beside the body; this call names none.
    expect(svc.record).toHaveBeenCalledWith(
      expect.objectContaining({ attendance: null }),
      'user-1',
      undefined,
    );
    await c.upsert(
      {
        depotId: DEPOT,
        weekStart: '2026-07-14',
        attendance: 5,
        agenda: 'a',
        actionItems: [],
      } as never,
      user,
    );
    expect(svc.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ attendance: 5 }),
      'user-1',
      undefined,
    );
  });
});

describe('IncidentController', () => {
  const svc = { record: jest.fn(), list: jest.fn(), get: jest.fn(), resolve: jest.fn() };
  const c = new IncidentController(svc as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  it('records with and without optionals, lists, gets and resolves', async () => {
    await c.record({ depotId: DEPOT, type: 'T', severity: 'LOW', title: 't' } as never, user);
    expect(svc.record).toHaveBeenCalledWith(
      expect.objectContaining({ description: null, courierName: null, orderRef: null }),
      'user-1',
    );
    await c.record(
      {
        depotId: DEPOT,
        type: 'T',
        severity: 'LOW',
        title: 't',
        description: 'd',
        courierName: 'k',
        orderRef: 'o',
      } as never,
      user,
    );
    expect(svc.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ description: 'd', courierName: 'k', orderRef: 'o' }),
      'user-1',
    );
    await c.list({ depotId: DEPOT, status: 'OPEN' } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT, { status: 'OPEN' });
    await c.get(ID, user);
    expect(svc.get).toHaveBeenCalledWith(ID);
    await c.resolve(ID, { note: 'done' } as never, user);
    expect(svc.resolve).toHaveBeenCalledWith(ID, 'done', 'user-1');
  });
});

describe('MaintenanceController', () => {
  const svc = { create: jest.fn(), list: jest.fn(), get: jest.fn(), markServiced: jest.fn() };
  const c = new MaintenanceController(svc as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  it('creates with and without lastServicedAt/note', async () => {
    await c.create({
      depotId: DEPOT,
      name: 'n',
      category: 'c',
      intervalDays: 30,
      nextDueAt: ISO,
    } as never);
    expect(svc.create).toHaveBeenCalledWith(
      expect.objectContaining({ lastServicedAt: null, note: null, intervalM3: null }),
    );
    await c.create({
      depotId: DEPOT,
      name: 'n',
      category: 'c',
      intervalDays: 30,
      nextDueAt: ISO,
      lastServicedAt: ISO,
      note: 'x',
    } as never);
    expect(svc.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ lastServicedAt: new Date(ISO), note: 'x' }),
    );
  });

  it('lists and marks serviced', async () => {
    await c.list({ depotId: DEPOT } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT);
    await c.markServiced(ID, user);
    expect(svc.markServiced).toHaveBeenCalledWith(ID);
  });
});

describe('Price override controllers', () => {
  const svc = {
    propose: jest.fn(),
    list: jest.fn(),
    countByProduct: jest.fn(),
    get: jest.fn(),
    approve: jest.fn(),
    reject: jest.fn(),
  };
  const depotC = new DepotPriceOverrideController(svc as never);
  const hqC = new PriceOverrideController(svc as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  it('proposes with and without note', async () => {
    await depotC.propose(user, DEPOT, {
      productId: 'p',
      productName: 'n',
      currentPrice: 1,
      adjustType: 'ABS',
      value: 2,
    } as never);
    expect(svc.propose).toHaveBeenCalledWith(
      DEPOT,
      'user-1',
      expect.objectContaining({ note: null }),
      false,
    );
    await depotC.propose(user, DEPOT, {
      productId: 'p',
      productName: 'n',
      currentPrice: 1,
      adjustType: 'ABS',
      value: 2,
      note: 'x',
    } as never);
    expect(svc.propose).toHaveBeenLastCalledWith(
      DEPOT,
      'user-1',
      expect.objectContaining({ note: 'x' }),
      false,
    );
  });

  it('lists with defaults and explicit values, counts, approves and rejects', async () => {
    await hqC.list({} as never);
    expect(svc.list).toHaveBeenCalledWith({ page: 1, limit: 20, status: 'PENDING' });
    await hqC.list({ page: 2, limit: 5, status: 'APPROVED' } as never);
    expect(svc.list).toHaveBeenLastCalledWith({ page: 2, limit: 5, status: 'APPROVED' });
    await hqC.countByProduct();
    expect(svc.countByProduct).toHaveBeenCalled();
    await hqC.approve(user, ID);
    expect(svc.approve).toHaveBeenCalledWith(ID, 'user-1');
    await hqC.reject(user, ID, { reason: 'terlalu rendah' });
    expect(svc.reject).toHaveBeenCalledWith(ID, 'user-1', 'terlalu rendah');
  });
});

describe('PricingController', () => {
  const svc = {
    create: jest.fn(),
    list: jest.fn(),
    get: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
  };
  // CA-2-12: the controller reads the business timezone to turn a date-only string into
  // the right instant, so the fake has to carry one.
  const c = new PricingController(svc as never, { businessTimeZone: 'Asia/Jakarta' } as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  // DEP-25 (owner decision B). A depot manager could write an ABSOLUTE price rule at any
  // priority, bypassing the HQ proposal queue that exists to approve exactly that. Percent rules
  // within a ceiling stay direct; everything else goes through a proposal unless HQ is acting.
  describe('direct pricing limits (DEP-25)', () => {
    const manager = { sub: 'm1', role: Role.MANAGER, depotId: DEPOT } as AuthenticatedUser;

    it('lets a manager write a percent rule inside the ceiling', async () => {
      await c.create(DEPOT, { adjustType: 'PERCENT', value: -10 } as never, manager);
      expect(svc.create).toHaveBeenCalled();
    });

    it.each([
      ['an ABSOLUTE price', { adjustType: 'ABSOLUTE', value: 15000 }],
      ['a FIXED rupiah delta', { adjustType: 'FIXED', value: -3000 }],
      ['a percent beyond the ceiling', { adjustType: 'PERCENT', value: -40 }],
      ['a percent beyond the ceiling upward', { adjustType: 'PERCENT', value: 25 }],
    ])('refuses a manager writing %s and points at the proposal queue', async (_n, body) => {
      await expect(c.create(DEPOT, body as never, manager)).rejects.toThrow(/usulan/i);
      expect(svc.create).not.toHaveBeenCalled();
    });

    it('treats a missing caller as not-HQ', async () => {
      await expect(
        c.create(DEPOT, { adjustType: 'ABSOLUTE', value: 1 } as never, undefined as never),
      ).rejects.toThrow(/usulan/i);
    });

    it('lets HQ write any rule', async () => {
      await c.create(DEPOT, { adjustType: 'ABSOLUTE', value: 15000 } as never, user);
      expect(svc.create).toHaveBeenCalled();
    });

    it('checks the RESULTING rule on update, and leaves an unrelated edit alone', async () => {
      svc.get.mockResolvedValue({ depotId: DEPOT, adjustType: 'PERCENT', value: -5 });
      await expect(c.update(ID, { value: -50 } as never, manager)).rejects.toThrow(/usulan/i);
      await expect(c.update(ID, { adjustType: 'ABSOLUTE' } as never, manager)).rejects.toThrow(/usulan/i);
      await c.update(ID, { value: -8 } as never, manager);
      await c.update(ID, { priority: 3 } as never, manager);
      expect(svc.update).toHaveBeenCalledTimes(2);
      // Switching an existing absolute rule OFF is never blocked; switching it back ON is.
      svc.get.mockResolvedValue({ depotId: DEPOT, adjustType: 'ABSOLUTE', value: 12000 });
      await c.update(ID, { active: false } as never, manager);
      await expect(c.update(ID, { active: true } as never, manager)).rejects.toThrow(/usulan/i);
    });
  });

  it('creates with defaults and with all optional fields', async () => {
    await c.create(DEPOT, { adjustType: 'ABS', value: 1 } as never, user);
    expect(svc.create).toHaveBeenCalledWith(
      DEPOT,
      expect.objectContaining({
        productId: null,
        daysOfWeek: [],
        startMinute: null,
        endMinute: null,
        validFrom: null,
        validUntil: null,
        priority: 0,
        active: true,
      }),
      'user-1',
    );
    await c.create(DEPOT, {
      productId: 'p',
      adjustType: 'ABS',
      value: 1,
      daysOfWeek: [1],
      startMinute: 60,
      endMinute: 120,
      validFrom: ISO,
      validUntil: ISO,
      priority: 5,
      active: false,
    } as never, user);
    expect(svc.create).toHaveBeenLastCalledWith(
      DEPOT,
      expect.objectContaining({
        productId: 'p',
        // A full ISO instant is left exactly as given: a caller that named a moment meant
        // that moment.
        validFrom: new Date(ISO),
        validUntil: new Date(ISO),
        priority: 5,
        active: false,
      }),
      'user-1',
    );
  });

  /*
   * CA-2-12: a promo's last day is a DAY, in Jakarta — not an instant in UTC.
   *
   * `new Date('2026-12-31')` is midnight UTC, which is 07:00 in Jakarta, so a rule valid
   * "until 31 December" stopped applying at seven that morning and one starting on the 1st
   * did not begin until seven. Every depot ran its promos seventeen hours short at one end
   * and seven hours late at the other.
   */
  it('reads a date-only window in the business zone, inclusive of the last day', async () => {
    await c.create(DEPOT, {
      adjustType: 'ABS',
      value: 1,
      validFrom: '2026-12-01',
      validUntil: '2026-12-31',
    } as never, user);

    const arg = svc.create.mock.calls.at(-1)![1] as { validFrom: Date; validUntil: Date };
    // 1 Dec 00:00 WIB is 30 Nov 17:00 UTC — the promo is live from the first minute of
    // the first day, not from 07:00.
    expect(arg.validFrom.toISOString()).toBe('2026-11-30T17:00:00.000Z');
    // 31 Dec 23:59:59.999 WIB. `isRuleActive` refuses `now > validUntil`, so the whole of
    // the 31st is inside the window.
    expect(arg.validUntil.toISOString()).toBe('2026-12-31T16:59:59.999Z');
  });

  it('reads a date-only patch the same way on update', async () => {
    await c.update(ID, { validUntil: '2026-12-31' } as never, user);

    // CA-2-53: the last argument is now the version, so the patch is the second one.
    const patch = svc.update.mock.calls.at(-1)![1] as { validUntil: Date };
    expect(patch.validUntil.toISOString()).toBe('2026-12-31T16:59:59.999Z');
  });

  it('lists, removes and updates with an empty and a full patch', async () => {
    await c.list(DEPOT);
    expect(svc.list).toHaveBeenCalledWith(DEPOT);
    await c.update(ID, {} as never, user);
    // CA-2-53: the version travels beside the body; this call names none.
    expect(svc.update).toHaveBeenCalledWith(ID, {}, 'user-1', undefined);
    await c.update(
      ID,
      {
        productId: 'p',
        adjustType: 'ABS',
        value: 1,
        daysOfWeek: [1],
        startMinute: 1,
        endMinute: 2,
        validFrom: ISO,
        validUntil: ISO,
        priority: 3,
        active: true,
      } as never,
      user,
    );
    expect(svc.update).toHaveBeenLastCalledWith(
      ID,
      expect.objectContaining({ productId: 'p', validFrom: new Date(ISO), active: true }),
      'user-1',
      undefined,
    );
    // productId explicitly null exercises the `?? null` inside the defined branch;
    // validFrom set to null exercises toDate(undefined) → null
    await c.update(ID, { productId: null, validFrom: null } as never, user);
    expect(svc.update).toHaveBeenLastCalledWith(
      ID,
      { productId: null, validFrom: null },
      'user-1',
      undefined,
    );
    await c.remove(ID, user);
    expect(svc.remove).toHaveBeenCalledWith(ID, 'user-1');
  });
});

describe('DepotController', () => {
  const svc = {
    browse: jest.fn(),
    listAllActive: jest.fn(),
    ownersAsOf: jest.fn(),
    listByIds: jest.fn(),
    findNearby: jest.fn(),
    listMine: jest.fn(),
    get: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    setQrisImage: jest.fn(),
    deactivate: jest.fn(),
    reactivate: jest.fn(),
    setOwners: jest.fn(),
  };
  const storage = { put: jest.fn() };
  const c = new DepotController(svc as never, storage as never);
  beforeEach(() => {
    jest.clearAllMocks();
    storage.put.mockResolvedValue({ url: 'https://cdn.example/qris/abc.png', key: 'qris/abc.png' });
    svc.listMine.mockResolvedValue([{ id: DEPOT }]);
    const saved = { id: DEPOT, code: 'JKT-01', ownershipType: 'HKP' };
    svc.create.mockResolvedValue(saved);
    svc.update.mockResolvedValue(saved);
    svc.deactivate.mockResolvedValue(saved);
    svc.reactivate.mockResolvedValue(saved);
    svc.setQrisImage.mockResolvedValue(saved);
    svc.listAllActive.mockResolvedValue([]);
    svc.listByIds.mockResolvedValue([]);
    // browse/get now map through PublicDepotView, so the stubs have to return real rows.
    svc.browse.mockResolvedValue({
      items: [{ id: DEPOT, name: 'D' }],
      total: 1,
      page: 1,
      limit: 20,
    });
    svc.get.mockResolvedValue({
      id: DEPOT,
      name: 'D',
      paymentBankAccountNumber: '123',
      contactPhone: '0811',
    });
    // nearby maps through NearbyDepotView for the same reason browse/get do.
    svc.findNearby.mockResolvedValue([
      {
        id: DEPOT,
        name: 'D',
        paymentBankAccountNumber: '123',
        distanceKm: 1.2,
        withinService: true,
      },
    ]);
  });

  /*
   * CA-2-15 / CA-4-09. Every staff console built its depot switcher from `GET /depots` —
   * the ANONYMOUS network directory — so a depot-scoped account opened the console on
   * whichever depot the network returned first, and the mobile manager console, which had
   * no switcher, never got off it. This route is the caller's own set, and it is the same
   * set the API enforces, so the switcher cannot offer a depot the next call will refuse.
   */
  describe('scope', () => {
    const OTHER = '22222222-2222-4222-8222-222222222222';
    const scoped = (...depotIds: string[]) =>
      ({ sub: 'kd-1', role: 'KEPALA_DEPOT', depotId: depotIds[0] ?? null, depotIds }) as never;

    it('answers a depot-scoped account with its OWN depots, never the network', async () => {
      svc.listByIds.mockResolvedValue([{ id: DEPOT, name: 'D' }]);
      const out = await c.scope(scoped(DEPOT));
      expect(svc.listByIds).toHaveBeenCalledWith([DEPOT]);
      expect(svc.listAllActive).not.toHaveBeenCalled();
      expect(svc.browse).not.toHaveBeenCalled();
      expect(out.map((d) => d.id)).toEqual([DEPOT]);
    });

    it('answers a manager with every depot in their resolved set', async () => {
      svc.listByIds.mockResolvedValue([
        { id: DEPOT, name: 'D' },
        { id: OTHER, name: 'E' },
      ]);
      await c.scope({
        sub: 'm',
        role: 'MANAGER',
        depotId: DEPOT,
        depotIds: [DEPOT, OTHER],
      } as never);
      expect(svc.listByIds).toHaveBeenCalledWith([DEPOT, OTHER]);
    });

    it('leaves head office with the whole active network', async () => {
      svc.listAllActive.mockResolvedValue([{ id: DEPOT, name: 'D' }]);
      const out = await c.scope({ sub: 'hq', role: 'HEAD_OFFICE', depotId: null } as never);
      expect(svc.listByIds).not.toHaveBeenCalled();
      expect(out).toHaveLength(1);
    });

    it('resolves a franchise owner from ownership, not from a supervision chain', async () => {
      const out = await c.scope({ sub: 'own-1', role: 'FRANCHISE_OWNER', depotId: null } as never);
      expect(svc.listMine).toHaveBeenCalledWith('own-1');
      expect(svc.listByIds).not.toHaveBeenCalled();
      expect(out.map((d) => d.id)).toEqual([DEPOT]);
    });

    it('publishes no bank details on a route every staff role can reach', async () => {
      svc.listByIds.mockResolvedValue([
        { id: DEPOT, name: 'D', paymentBankAccountNumber: '123', ownerId: 'own-1' },
      ]);
      const [one] = await c.scope(scoped(DEPOT));
      expect(one).not.toHaveProperty('paymentBankAccountNumber');
      expect(one).not.toHaveProperty('ownerId');
    });
  });

  /*
   * L2.3 — the customer has to be told which methods this depot can actually take, and
   * UAT-M11-09 (right below) is why they cannot simply be sent the account number to
   * check for themselves. Two booleans answer the question and publish nothing: whether
   * a transfer has anywhere to land, and whether there is a QRIS code to scan.
   *
   * Production on 2026-08-26: three active depots, none with either. Checkout offered
   * both buttons to every customer anyway.
   */
  it('says whether the depot can take a transfer or a QRIS, without saying where', async () => {
    svc.findNearby.mockResolvedValue([
      {
        id: DEPOT,
        name: 'D',
        paymentBankAccountNumber: '123',
        paymentQrisImageUrl: null,
        distanceKm: 1.2,
        withinService: true,
      },
    ]);
    const [near] = await c.nearby({ lat: 1, lng: 2 } as never);
    expect(near.acceptsTransfer).toBe(true);
    expect(near.acceptsQris).toBe(false);
    expect(near).not.toHaveProperty('paymentBankAccountNumber');
  });

  it('treats a blank account as unable to take a transfer', async () => {
    svc.findNearby.mockResolvedValue([
      {
        id: DEPOT,
        name: 'D',
        paymentBankAccountNumber: '   ',
        paymentQrisImageUrl: 'https://cdn.example/q.png',
        distanceKm: 1,
        withinService: true,
      },
    ]);
    const [near] = await c.nearby({ lat: 1, lng: 2 } as never);
    expect(near.acceptsTransfer).toBe(false);
    expect(near.acceptsQris).toBe(true);
  });

  /*
   * Self-pickup ("ambil sendiri"). order-service reads `acceptsPickup` off the anonymous depot
   * view (it pages through browse with includeArea=true) to decide whether an app order may skip
   * the courier. The switch is a per-depot setting, so it is filled in HERE, where the config
   * is — `PublicDepotView.from` stays the single-parameter function `Array.map` needs.
   */
  describe('acceptsPickup', () => {
    const OTHER = '33333333-3333-4333-8333-333333333333';
    const area = [[{ lat: 1, lng: 1 }]];
    const rows = [
      { id: DEPOT, name: 'D', serviceArea: area, operatingHours: {}, holidays: [] },
      { id: OTHER, name: 'E', serviceArea: null, operatingHours: {}, holidays: [] },
    ];
    const withConfig = (pickupEnabled: (id: string) => boolean) =>
      new DepotController(svc as never, storage as never, { pickupEnabled } as never);

    beforeEach(() => {
      svc.browse.mockResolvedValue({ items: rows, total: 2, page: 1, limit: 20, totalPages: 1 });
      svc.get.mockImplementation(async (id: string) => rows.find((r) => r.id === id));
      svc.findNearby.mockResolvedValue(rows.map((r) => ({ ...r, distanceKm: 1, withinService: true })));
    });

    it('is false on the projection itself, which keeps its single parameter', () => {
      expect(PublicDepotView.from).toHaveLength(1);
      expect(PublicDepotView.from(rows[0] as never).acceptsPickup).toBe(false);
    });

    it('is false on browse, nearby and detail while the switch is off or no config is wired', async () => {
      for (const ctl of [c, withConfig(() => false)]) {
        const page = await ctl.browse({ page: 1 } as never);
        expect(page.items.map((i) => i.acceptsPickup)).toEqual([false, false]);
        const near = await ctl.nearby({ lat: 1, lng: 2 } as never);
        expect(near.map((i) => i.acceptsPickup)).toEqual([false, false]);
        expect((await ctl.get(DEPOT, {})).acceptsPickup).toBe(false);
      }
    });

    it('is true on browse, nearby and detail for exactly the depots whose switch is on', async () => {
      const pickupEnabled = jest.fn((id: string) => id === DEPOT);
      const ctl = withConfig(pickupEnabled);
      const page = await ctl.browse({ page: 1 } as never);
      expect(page.items.map((i) => i.acceptsPickup)).toEqual([true, false]);
      const near = await ctl.nearby({ lat: 1, lng: 2 } as never);
      expect(near.map((i) => i.acceptsPickup)).toEqual([true, false]);
      expect((await ctl.get(DEPOT, {})).acceptsPickup).toBe(true);
      expect((await ctl.get(OTHER, {})).acceptsPickup).toBe(false);
      // Asked by each depot's own id — never by a list index.
      expect(new Set(pickupEnabled.mock.calls.map(([id]) => id))).toEqual(new Set([DEPOT, OTHER]));
    });

    it('rides the includeArea variants too, which is the route order-service reads', async () => {
      const ctl = withConfig((id) => id === DEPOT);
      const page = await ctl.browse({ page: 1, includeArea: true } as never);
      expect(page.items.map((i) => [i.acceptsPickup, i.serviceArea])).toEqual([
        [true, area],
        [false, null],
      ]);
      expect(await ctl.get(DEPOT, { includeArea: true })).toMatchObject({
        acceptsPickup: true,
        serviceArea: area,
      });
    });

    // Not anonymous, but the same view type: a field it always answered false on would lie.
    it('tells the staff depot switcher the same truth, for a franchise owner and for the rest', async () => {
      const ctl = withConfig((id) => id === DEPOT);
      svc.listMine.mockResolvedValue(rows);
      svc.listAllActive.mockResolvedValue(rows);
      const owner = await ctl.scope({ sub: 'own-1', role: 'FRANCHISE_OWNER', depotId: null } as never);
      expect(owner.map((d) => d.acceptsPickup)).toEqual([true, false]);
      const hq = await ctl.scope({ sub: 'hq', role: 'HEAD_OFFICE', depotId: null } as never);
      expect(hq.map((d) => d.acceptsPickup)).toEqual([true, false]);
    });

    it('follows the real setting resolution: a depot override wins over the network value', async () => {
      const cache = new SettingsCache({
        loadAll: async () => [
          { scope: 'GLOBAL', depotId: null, key: 'pickupEnabled', value: '1' },
          { scope: 'DEPOT', depotId: OTHER, key: 'pickupEnabled', value: '0' },
        ],
      });
      await cache.refresh();
      const ctl = new DepotController(
        svc as never,
        storage as never,
        new DepotConfigService({} as never, cache),
      );
      const page = await ctl.browse({ page: 1 } as never);
      expect(page.items.map((i) => i.acceptsPickup)).toEqual([true, false]);
      const near = await ctl.nearby({ lat: 1, lng: 2 } as never);
      expect(near.map((i) => i.acceptsPickup)).toEqual([true, false]);
      expect((await ctl.get(OTHER, {})).acceptsPickup).toBe(false);
    });
  });

  it('publishes the drawn service area only when it is asked for', async () => {
    const area = [[{ lat: 1, lng: 1 }]];
    const rows = [
      { id: 'a', serviceArea: area, operatingHours: {}, holidays: [] },
      { id: 'b', serviceArea: null, operatingHours: {}, holidays: [] },
      { id: 'c', operatingHours: {}, holidays: [] },
    ];
    svc.browse.mockResolvedValue({ items: rows, total: 3, page: 1, limit: 20, totalPages: 1 });
    svc.get.mockResolvedValue(rows[0]);

    const plain = await c.browse({ page: 1 } as never);
    expect(plain.items.some((i) => 'serviceArea' in i)).toBe(false);
    expect('serviceArea' in (await c.get(DEPOT, {}))).toBe(false);

    const withArea = await c.browse({ page: 1, includeArea: true } as never);
    expect(withArea.items.map((i) => i.serviceArea)).toEqual([area, null, null]);
    expect((await c.get(DEPOT, { includeArea: true })).serviceArea).toEqual(area);
  });

  // UAT-M11-09: the public routes used to serve the whole DepotRecord, publishing every
  // depot's bank account to anonymous callers.
  it('keeps bank details and ownership out of the public browse/detail/nearby payloads', async () => {
    const leaks = [
      'paymentBankName',
      'paymentBankAccountNumber',
      'paymentBankAccountHolder',
      'paymentQrisImageUrl',
      'ownerId',
      'ownershipType',
    ];
    const page = await c.browse({ page: 1 } as never);
    const one = await c.get(DEPOT, {});
    // `nearby` is anonymous too and was still returning the whole DepotRecord — the same
    // leak this test was written to close, one route over.
    const near = await c.nearby({ lat: 1, lng: 2 } as never);
    for (const key of leaks) {
      expect(page.items[0]).not.toHaveProperty(key);
      expect(one).not.toHaveProperty(key);
      expect(near[0]).not.toHaveProperty(key);
    }
    expect(one).toHaveProperty('name');
    // …while still carrying what the "buka/tutup" badge and the distance chip need.
    expect(near[0]).toMatchObject({ name: 'D', distanceKm: 1.2, withinService: true });
    expect(near[0]).toHaveProperty('operatingHours');
    expect(near[0]).toHaveProperty('holidays');
  });

  it('serves the payment destination only on the dedicated authenticated route', async () => {
    await expect(c.paymentInfo(DEPOT)).resolves.toMatchObject({
      name: 'D',
      paymentBankAccountNumber: '123',
    });
  });

  /**
   * Deliberate, and written down here because an audit read it as a hole twice.
   *
   * `GET /depots/:id/payment-info` is readable by ANY signed-in caller, and that is the
   * requirement: payment in this product is direct-to-depot, so a customer at checkout —
   * who holds no depot capability and belongs to no depot — has to be able to read where
   * to transfer. What it must never become is anonymous, or a bulk read: the bank account
   * of every depot in one call is a scraping target, and that is why the field is stripped
   * from the public list, the public `:id` projection and `nearby` (asserted above).
   *
   * If this test fails because the route was locked down, the checkout screen broke. Widen
   * it back, or move the payment destination into the order the customer is paying for.
   */
  /**
   * The customer help screen's CS number. Same shape as payment-info, same reasoning: a
   * customer holds no depot capability, so the route cannot demand one — but it serves one
   * depot at a time to a signed-in caller, never the anonymous bulk directory that
   * `internal/contacts` exists to avoid.
   *
   * Before this route the help page shipped `+62 812-9000-0100` as a literal, so every
   * customer who pressed "hubungi kami" called a number nobody at Hydromart owns.
   */
  it('serves the depot contact phone to a signed-in caller, one depot at a time', async () => {
    await expect(c.contact(DEPOT)).resolves.toEqual({ name: 'D', contactPhone: '0811' });

    const handler = DepotController.prototype.contact;
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeFalsy();
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata(CAPABILITY_KEY, handler)).toBeUndefined();
  });

  it('gallonDeposit: answers the depot rate, 404s through get(), and is 0 when no config is wired', async () => {
    const withConfig = new DepotController(
      svc as never,
      storage as never,
      {
        gallonDepositIdr: (id: string) => (id === DEPOT ? 25000 : 0),
      } as never,
    );
    await expect(withConfig.gallonDeposit(DEPOT)).resolves.toEqual({ gallonDepositIdr: 25000 });
    expect(svc.get).toHaveBeenCalledWith(DEPOT, true);
    await expect(c.gallonDeposit(DEPOT)).resolves.toEqual({ gallonDepositIdr: 0 });
  });

  it('is deliberately readable by any signed-in caller — checkout depends on it', () => {
    const handler = DepotController.prototype.paymentInfo;
    // No @Public(): the route is authenticated, the global JwtAuthGuard reads this key.
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeFalsy();
    // …and no @Roles()/@Can(): a customer holds no depot role and must still pass.
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata(CAPABILITY_KEY, handler)).toBeUndefined();
  });

  // Depot SOP §3: order-service's cron reads the depot phone numbers here rather than off
  // the public projection, so they are not scrapeable by an anonymous caller.
  it('serves depot phone numbers only on the internal-key route', async () => {
    svc.listAllActive.mockResolvedValueOnce([
      { id: DEPOT, name: 'D', contactPhone: '0811', paymentBankAccountNumber: '123' },
      { id: 'd2', name: 'E', contactPhone: null },
    ]);
    const out = await c.internalContacts();
    expect(out).toEqual({
      depots: [
        { id: DEPOT, name: 'D', contactPhone: '0811' },
        { id: 'd2', name: 'E', contactPhone: null },
      ],
    });
    // listAllActive, not browse — browse clamps at 100 and would silently drop the rest.
    expect(svc.listAllActive).toHaveBeenCalled();
    expect(svc.browse).not.toHaveBeenCalledWith(expect.objectContaining({ limit: 1000 }), true);
    // …and the public browse next to it still carries no phone number at all.
    const page = await c.browse({ page: 1 } as never);
    expect(page.items[0]).not.toHaveProperty('contactPhone');
  });

  it('browses, finds nearby (default+explicit), manages, mine, get and remove', async () => {
    await c.browse({ page: 1 } as never);
    expect(svc.browse).toHaveBeenCalledWith({ page: 1 }, true);
    await c.nearby({ lat: 1, lng: 2 } as never);
    expect(svc.findNearby).toHaveBeenCalledWith(1, 2, 10);
    await c.nearby({ lat: 1, lng: 2, limit: 3 } as never);
    expect(svc.findNearby).toHaveBeenLastCalledWith(1, 2, 3);
    const owned = await c.internalOwned('owner-1');
    expect(owned).toEqual({ depotIds: [DEPOT] });
    // Owner lookup for the franchise revenue push: both an owned and an ownerless depot.
    svc.get.mockResolvedValueOnce({ ownerId: 'owner-1', ownershipType: 'WARALABA' });
    svc.ownersAsOf.mockResolvedValueOnce([{ ownerId: 'owner-1', sharePct: 100, isPrimary: true }]);
    expect(await c.internalOwner(DEPOT, {})).toEqual({
      ownerId: 'owner-1',
      owners: [{ ownerId: 'owner-1', sharePct: 100, isPrimary: true }],
      ownershipType: 'WARALABA',
    });
    svc.get.mockResolvedValueOnce({ ownerId: null, ownershipType: 'HKP' });
    svc.ownersAsOf.mockResolvedValueOnce([]);
    expect(await c.internalOwner(DEPOT, { asOf: '2026-05-01T00:00:00Z' })).toEqual({
      ownerId: null,
      owners: [],
      ownershipType: 'HKP',
    });
    expect(svc.ownersAsOf).toHaveBeenLastCalledWith(DEPOT, new Date('2026-05-01T00:00:00Z'));
    // Who decides a kasbon raised at this depot. Null is an answer, not a failure: a depot
    // with no assistant yet has nobody who may approve one, and hr-service refuses it.
    svc.get.mockResolvedValueOnce({ assistantSupervisorId: 'asv-1' });
    expect(await c.internalAssistant(DEPOT)).toEqual({ assistantSupervisorId: 'asv-1' });
    svc.get.mockResolvedValueOnce({ assistantSupervisorId: null });
    expect(await c.internalAssistant(DEPOT)).toEqual({ assistantSupervisorId: null });
    // Who oversees it: the assistant and everyone above, ids only. Without the hierarchy
    // service wired (a hand-built controller) the answer is simply nobody.
    svc.get.mockResolvedValueOnce({ assistantSupervisorId: 'asv-1' });
    const overseersOfAssistant = jest.fn().mockResolvedValue(['asv-1', 'spv-1']);
    const wired = new DepotController(svc as never, storage as never, undefined, {
      overseersOfAssistant,
    } as never);
    expect(await wired.internalOverseers(DEPOT)).toEqual({ ids: ['asv-1', 'spv-1'] });
    expect(overseersOfAssistant).toHaveBeenCalledWith('asv-1');
    svc.get.mockResolvedValueOnce({ assistantSupervisorId: null });
    expect(await c.internalOverseers(DEPOT)).toEqual({ ids: [] });
    // The depot's current owners are woken for what an owner may decide, though no chain holds them:
    // a co-owner is listed too, and one who is also in the chain is listed once.
    svc.get.mockResolvedValueOnce({
      assistantSupervisorId: 'asv-1',
      ownerId: 'own-1',
      owners: [
        { ownerId: 'own-1', sharePct: 60, isPrimary: true },
        { ownerId: 'own-2', sharePct: 40, isPrimary: false },
        { ownerId: 'spv-1', sharePct: 0.01, isPrimary: false },
      ],
    });
    expect(await wired.internalOverseers(DEPOT)).toEqual({ ids: ['asv-1', 'spv-1', 'own-1', 'own-2'] });
    // An owner on a depot with no chain at all (a controller built without the hierarchy), and a depot
    // read without its owner list: the mirrored primary stands in.
    svc.get.mockResolvedValueOnce({ assistantSupervisorId: null, ownerId: 'own-3' });
    expect(await c.internalOverseers(DEPOT)).toEqual({ ids: ['own-3'] });
    await c.manage(user, {} as never);
    expect(svc.browse).toHaveBeenLastCalledWith({}, false);
    await c.mine(user);
    expect(svc.listMine).toHaveBeenCalledWith('user-1');
    await c.get(ID, {});
    expect(svc.get).toHaveBeenCalledWith(ID, true);
    await c.remove(ID, user);
    expect(svc.deactivate).toHaveBeenCalledWith(ID, { force: false });
    // DEP-10: only the literal string 'true' forces it.
    await c.remove(ID, user, 'true');
    expect(svc.deactivate).toHaveBeenLastCalledWith(ID, { force: true });
    await c.remove(ID, user, 'yes');
    expect(svc.deactivate).toHaveBeenLastCalledWith(ID, { force: false });
    svc.reactivate.mockResolvedValueOnce({ id: ID, code: 'D1', active: true });
    await expect(c.reactivate(ID, user)).resolves.toMatchObject({ active: true });
    expect(svc.reactivate).toHaveBeenCalledWith(ID, {});
    // A franchise owner closes and opens in their own name, and never past work still in flight.
    const owner = { ...user, sub: 'own-1', role: 'FRANCHISE_OWNER' } as never;
    await c.remove(ID, owner, 'true');
    expect(svc.deactivate).toHaveBeenLastCalledWith(ID, { force: false, owner: 'own-1' });
    svc.reactivate.mockResolvedValueOnce({ id: ID, code: 'D1', active: true });
    await c.reactivate(ID, owner);
    expect(svc.reactivate).toHaveBeenLastCalledWith(ID, { owner: 'own-1' });
  });

  /*
   * DPT-1: `manage` is the full record — bank account and QRIS included — and
   * `depotDirectory` admits KEPALA_DEPOT, MANAGER and FRANCHISE_OWNER. The guard only
   * checks a depot the request NAMES, and this route names none, so every one of them read
   * every depot's payment destination. The list is now cut to the caller's own depots.
   */
  it('manage narrows a depot-scoped caller to its own depots', async () => {
    await c.manage(
      { sub: 'k1', role: Role.KEPALA_DEPOT, depotId: DEPOT } as AuthenticatedUser,
      { search: 'x' } as never,
    );
    expect(svc.browse).toHaveBeenLastCalledWith({ search: 'x', depotIds: [DEPOT] }, false);
    await c.manage(
      { sub: 'm1', role: Role.MANAGER, depotId: null, depotIds: [DEPOT, 'd2'] } as never,
      {} as never,
    );
    expect(svc.browse).toHaveBeenLastCalledWith({ depotIds: [DEPOT, 'd2'] }, false);
  });

  it('manage narrows a franchise owner to the depots they own', async () => {
    await c.manage(
      { sub: 'owner-9', role: Role.FRANCHISE_OWNER, depotId: null } as AuthenticatedUser,
      {} as never,
    );
    expect(svc.browse).toHaveBeenLastCalledWith({ ownerId: 'owner-9' }, false);
  });

  it('creates with defaults and with all optional fields', async () => {
    const base = {
      code: 'C',
      name: 'N',
      ownershipType: 'CORPORATE',
      address: 'a',
      city: 'c',
      province: 'p',
      lat: 1,
      lng: 2,
      deliveryFee: 5000,
    };
    await c.create(base as never, user);
    expect(svc.create).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceRadiusKm: 5,
        minOrderAmount: null,
        ownerId: null,
        operatingHours: {},
        holidays: [],
      }),
    );
    await c.create(
      {
        ...base,
        serviceRadiusKm: 7,
        minOrderAmount: 1,
        ownerId: 'o',
        paymentBankName: 'b',
        paymentBankAccountNumber: '1',
        paymentBankAccountHolder: 'h',
        paymentQrisImageUrl: 'u',
        operatingHours: { mon: {} },
        holidays: [{ date: 'd' }],
      } as never,
      user,
    );
    expect(svc.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serviceRadiusKm: 7,
        minOrderAmount: 1,
        ownerId: 'o',
        paymentBankName: 'b',
      }),
    );
  });

  describe('drawn service area on create and update', () => {
    const square = [
      [
        { lat: 0, lng: 0 },
        { lat: 0, lng: 1 },
        { lat: 1, lng: 1 },
        { lat: 1, lng: 0 },
      ],
    ];
    const base = {
      code: 'A',
      name: 'n',
      ownershipType: 'HKP',
      address: 'a',
      city: 'c',
      province: 'p',
      lat: 1,
      lng: 2,
      deliveryFee: 5000,
    };

    it('stores a valid area on create, and null when none is given', async () => {
      await c.create({ ...base, serviceArea: square } as never, user);
      expect(svc.create).toHaveBeenLastCalledWith(expect.objectContaining({ serviceArea: square }));
      await c.create(base as never, user);
      expect(svc.create).toHaveBeenLastCalledWith(expect.objectContaining({ serviceArea: null }));
      await c.create({ ...base, serviceArea: [] } as never, user);
      expect(svc.create).toHaveBeenLastCalledWith(expect.objectContaining({ serviceArea: null }));
    });

    it('on update: sets it, clears it with null or [], and leaves it alone when absent', async () => {
      await c.update(ID, { serviceArea: square } as never, user);
      expect(svc.update).toHaveBeenLastCalledWith(ID, { serviceArea: square }, undefined, true);
      await c.update(ID, { serviceArea: null } as never, user);
      expect(svc.update).toHaveBeenLastCalledWith(ID, { serviceArea: null }, undefined, true);
      await c.update(ID, { serviceArea: [] } as never, user);
      expect(svc.update).toHaveBeenLastCalledWith(ID, { serviceArea: null }, undefined, true);
      await c.update(ID, { city: 'x' } as never, user);
      expect(svc.update).toHaveBeenLastCalledWith(ID, { city: 'x' }, undefined, true);
    });

    it('refuses an area that crosses itself, with the reason, before anything is saved', async () => {
      const bowtie = [
        [
          { lat: 0, lng: 0 },
          { lat: 1, lng: 1 },
          { lat: 0, lng: 1 },
          { lat: 1, lng: 0 },
        ],
      ];
      svc.update.mockClear();
      svc.create.mockClear();
      await expect(c.update(ID, { serviceArea: bowtie } as never, user)).rejects.toThrow(
        /serviceArea.*berpotongan/,
      );
      await expect(c.create({ ...base, serviceArea: bowtie } as never, user)).rejects.toThrow(
        /berpotongan/,
      );
      expect(svc.update).not.toHaveBeenCalled();
      expect(svc.create).not.toHaveBeenCalled();
    });
  });

  describe('audit trail', () => {
    const env = { ...process.env };
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    beforeEach(() => {
      process.env.AUTH_SERVICE_URL = 'http://auth:3001';
      process.env.INTERNAL_SERVICE_KEY = 'k';
      fetchMock.mockClear();
      global.fetch = fetchMock as never;
    });
    afterEach(() => {
      process.env = { ...env };
    });
    const sent = () => fetchMock.mock.calls.map((call) => JSON.parse(call[1].body));

    it('records who created, changed, deactivated and re-QRIS-ed a depot', async () => {
      await c.create(
        {
          code: 'JKT-01',
          name: 'n',
          ownershipType: 'HKP',
          address: 'a',
          city: 'c',
          province: 'p',
          lat: 1,
          lng: 2,
          deliveryFee: 1,
        } as never,
        user,
      );
      await c.update(
        ID,
        { city: 'x', paymentBankAccountNumber: '999', serviceRadiusKm: 3 } as never,
        user,
      );
      await c.remove(ID, user);
      await c.reactivate(ID, user);
      expect(sent()).toEqual([
        expect.objectContaining({ action: 'depot.create', actorId: 'user-1', target: 'JKT-01' }),
        expect.objectContaining({ action: 'depot.update', actorId: 'user-1', target: 'JKT-01' }),
        expect.objectContaining({
          action: 'depot.deactivate',
          actorId: 'user-1',
          target: 'JKT-01',
        }),
        // Reopening is on the trail too: closings alone would tell half the story.
        expect.objectContaining({
          action: 'depot.reactivate',
          actorId: 'user-1',
          target: 'JKT-01',
        }),
      ]);
    });

    it('names the changed fields but never their values', async () => {
      await c.update(
        ID,
        {
          paymentBankAccountNumber: '1234567890',
          paymentQrisImageUrl: 'https://x/q.png',
          city: 'Bogor',
        } as never,
        user,
      );
      const [event] = sent();
      expect(event.metadata.changed).toEqual([
        'city',
        'paymentBankAccountNumber',
        'paymentQrisImageUrl',
      ]);
      const wire = JSON.stringify(event);
      expect(wire).not.toContain('1234567890');
      expect(wire).not.toContain('Bogor');
      expect(wire).not.toContain('q.png');
    });

    it('names who was made the payee and who stopped being one, and skips a save of nothing', async () => {
      const was = {
        code: 'JKT-01',
        ownershipType: 'WARALABA',
        owners: [{ ownerId: 'a', sharePct: 100, isPrimary: true, effectiveFrom: 'x' }],
      };
      const now = { ...was, owners: [{ ownerId: 'b', sharePct: 100, isPrimary: true }] };
      svc.setOwners
        .mockResolvedValueOnce({ before: was, after: now })
        .mockResolvedValueOnce({ before: now, after: null });
      const dto = { ownershipType: 'WARALABA', owners: now.owners, seenUpdatedAt: 's' };
      await expect(c.setOwners(ID, dto as never, user)).resolves.toBe(now);
      expect(svc.setOwners).toHaveBeenCalledWith(ID, 'WARALABA', now.owners, 's');
      // The same owners again: the depot as it stands, and no second line.
      await expect(c.setOwners(ID, dto as never, user)).resolves.toBe(now);
      expect(sent()).toEqual([
        expect.objectContaining({
          action: 'depot.owners.update',
          target: 'JKT-01',
          metadata: {
            depotId: ID,
            from: { ownershipType: 'WARALABA', owners: [{ ownerId: 'a', sharePct: 100, isPrimary: true }] },
            to: { ownershipType: 'WARALABA', owners: now.owners },
          },
        }),
      ]);
    });

    it('does not audit a refused change', async () => {
      svc.update.mockRejectedValueOnce(new Error('stale'));
      await expect(c.update(ID, { city: 'x' } as never, user)).rejects.toThrow('stale');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('survives an unreachable trail: the save still succeeds', async () => {
      fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await expect(c.update(ID, { city: 'x' } as never, user)).resolves.toMatchObject({
        code: 'JKT-01',
      });
    });
  });

  it('updates a depot', async () => {
    await c.update(ID, { active: false } as never, { ...(user as object), role: 'HEAD_OFFICE' } as never);
    expect(svc.update).toHaveBeenCalledWith(ID, { active: false }, undefined, true);
  });

  // A MANAGER edits the depot; only head office may change who owns it and how revenue splits.
  it('tells the service whether the caller may change owners', async () => {
    await c.update(ID, { name: 'x' } as never, { ...(user as object), role: 'MANAGER' } as never);
    expect(svc.update).toHaveBeenLastCalledWith(ID, { name: 'x' }, undefined, false);
    await c.update(ID, { name: 'x' } as never, { ...(user as object), role: 'DIREKTUR' } as never);
    expect(svc.update).toHaveBeenLastCalledWith(ID, { name: 'x' }, undefined, true);
  });

  // The full record carries bank details and ownership: a franchise owner may open their own
  // depot's row and nobody else's.
  it('lets a franchise owner manage only their own depot', async () => {
    const owner = {
      sub: 'owner-1',
      role: Role.FRANCHISE_OWNER,
      depotId: null,
    } as AuthenticatedUser;
    svc.get.mockResolvedValue({ id: DEPOT, ownerId: 'owner-2' });
    await expect(c.manageOne(owner, DEPOT)).rejects.toBeInstanceOf(ForbiddenException);
    svc.get.mockResolvedValue({ id: DEPOT, ownerId: 'owner-1' });
    await expect(c.manageOne(owner, DEPOT)).resolves.toMatchObject({ id: DEPOT });
    // A head-office role is not owner-scoped at all.
    await expect(c.manageOne(user, DEPOT)).resolves.toMatchObject({ id: DEPOT });
  });

  describe('uploadQris', () => {
    // H-20: the upload path reads magic bytes, so a fake file needs real ones.
    const PNG_BYTES = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(8),
    ]);
    const file = (over: Partial<{ mimetype: string; size: number; buffer: Buffer }> = {}) => ({
      buffer: PNG_BYTES,
      mimetype: 'image/png',
      size: 10,
      originalname: 'q.png',
      ...over,
    });

    it('rejects a missing file', async () => {
      await expect(c.uploadQris(ID, undefined)).rejects.toBeInstanceOf(BadRequestException);
    });
    it('rejects an unsupported file, however it was labelled', async () => {
      await expect(
        c.uploadQris(ID, file({ buffer: Buffer.from('%PDF-1.7 not an image') }) as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        c.uploadQris(ID, file({ buffer: Buffer.from('<script>alert(1)</script>  ') }) as never),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
    it('rejects a file over the size limit', async () => {
      await expect(
        c.uploadQris(ID, file({ size: 6 * 1024 * 1024 }) as never),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
    });
    it('stores the file and persists the ABSOLUTE url the storage returns', async () => {
      await c.uploadQris(ID, file() as never);
      expect(storage.put).toHaveBeenCalledWith({
        body: PNG_BYTES,
        contentType: 'image/png',
        ext: 'png',
      });
      // CA-2-53: an image upload is not a form edit, so it has its own method and carries
      // no version to compare.
      expect(svc.setQrisImage).toHaveBeenCalledWith(ID, 'https://cdn.example/qris/abc.png');
    });

    it('records the QRIS change in the audit trail, without the image address', async () => {
      const fetchMock = jest.fn().mockResolvedValue({ ok: true });
      global.fetch = fetchMock as never;
      process.env.AUTH_SERVICE_URL = 'http://auth:3001';
      process.env.INTERNAL_SERVICE_KEY = 'k';
      try {
        await c.uploadQris(ID, file() as never, user);
        const event = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(event).toMatchObject({
          action: 'depot.qris.update',
          actorId: 'user-1',
          target: 'JKT-01',
        });
        expect(JSON.stringify(event)).not.toContain('abc.png');
      } finally {
        delete process.env.AUTH_SERVICE_URL;
        delete process.env.INTERNAL_SERVICE_KEY;
      }
    });

    // Unreachable object storage is infrastructure, not a bad request — and the depot must
    // NOT be left pointing at an image that was never written.
    it('answers 503 and writes nothing when storage is down', async () => {
      storage.put.mockRejectedValueOnce(new Error('endpoint unreachable'));
      await expect(c.uploadQris(ID, file() as never)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(svc.update).not.toHaveBeenCalled();
    });
  });
});

describe('HierarchyController', () => {
  const svc = { scopedDepotIds: jest.fn().mockResolvedValue([DEPOT]) };
  const c = new HierarchyController(svc as never);

  it('treats a missing role query as an empty role', async () => {
    expect(await c.internalScope(ID, undefined as never)).toEqual({ depotIds: [DEPOT] });
    expect(svc.scopedDepotIds).toHaveBeenCalledWith(ID, '');
  });
});

describe('DepotTargetController', () => {
  const svc = { get: jest.fn(), set: jest.fn() };
  const c = new DepotTargetController(svc as never);
  beforeEach(() => jest.clearAllMocks());

  it('gets and sets a monthly target', async () => {
    await c.get({ depotId: DEPOT, month: '2026-07' } as never);
    expect(svc.get).toHaveBeenCalledWith(DEPOT, '2026-07');
    await c.set(
      {
        depotId: DEPOT,
        month: '2026-07',
        revenueTargetIdr: 1,
        ordersTarget: 2,
        slaTargetPct: 3,
        newCustomersTarget: 4,
        gallonsTarget: 5,
      } as never,
      user,
    );
    expect(svc.set).toHaveBeenCalledWith(
      expect.objectContaining({ depotId: DEPOT, month: '2026-07', gallonsTarget: 5 }),
      'user-1',
      undefined,
    );
  });
});

describe('DepotTargetInternalController', () => {
  it('reads the month targets of the depots named in one call', async () => {
    const svc = { forMonth: jest.fn().mockResolvedValue([{ depotId: DEPOT }]) };
    const c = new DepotTargetInternalController(svc as never);
    expect(await c.byMonth({ depotIds: [DEPOT], month: '2026-11' } as never)).toEqual([{ depotId: DEPOT }]);
    expect(svc.forMonth).toHaveBeenCalledWith([DEPOT], '2026-11');
  });
});

describe('RosterController', () => {
  const svc = { week: jest.fn(), setCell: jest.fn(), bulkSet: jest.fn() };
  const c = new RosterController(svc as never);
  beforeEach(() => jest.clearAllMocks());

  // B1: every route hands the CALLER to the service — that is where the depot check is.
  const kd = { sub: 'kd-1', role: 'KEPALA_DEPOT', phone: '0811', depotId: DEPOT } as never;

  it('reads a week, sets one cell and bulk-sets, always passing the caller', async () => {
    await c.week({ depotId: DEPOT, weekStart: '2026-07-14' } as never, kd);
    expect(svc.week).toHaveBeenCalledWith(kd, DEPOT, '2026-07-14');
    await c.setCell(
      {
        depotId: DEPOT,
        weekStart: '2026-07-14',
        staffId: 's',
        staffName: 'n',
        day: 0,
        shift: 'MORNING',
      } as never,
      kd,
    );
    expect(svc.setCell).toHaveBeenCalledWith(kd, DEPOT, '2026-07-14', 's', 'n', 0, 'MORNING');
    await c.bulk({ depotId: DEPOT, weekStart: '2026-07-14', cells: [] } as never, kd);
    expect(svc.bulkSet).toHaveBeenCalledWith(kd, DEPOT, '2026-07-14', []);
  });
});

describe('SubscriptionController', () => {
  const svc = {
    list: jest.fn(),
    create: jest.fn(),
    get: jest.fn(),
    pause: jest.fn(),
    resume: jest.fn(),
    activeCustomerIds: jest.fn(),
    rehome: jest.fn(),
  };
  const c = new SubscriptionController(svc as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  // Owner decision 2026-11-21: the scheduler's re-home sweep is a straight hand-off.
  it('runs the re-home sweep for the scheduler', async () => {
    svc.rehome.mockResolvedValue({ checked: 3, moved: 1, ok: true });
    await expect(c.rehome()).resolves.toEqual({ checked: 3, moved: 1, ok: true });
  });

  // S2. Ids only: the caller is customer-service filling in one boolean per person, and the
  // subscription's product, cadence and note are none of its business.
  it('answers the internal read with ids alone, wrapped for the caller', async () => {
    svc.activeCustomerIds.mockResolvedValue(['c1', 'c2']);
    await expect(c.activeCustomerIds(DEPOT)).resolves.toEqual({ customerIds: ['c1', 'c2'] });
    expect(svc.activeCustomerIds).toHaveBeenCalledWith(DEPOT);
  });

  it('lists, creates with defaults/optionals, pauses and resumes', async () => {
    await c.list({ depotId: DEPOT, status: 'ACTIVE' } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT, { status: 'ACTIVE' });
    // Inverted by D10. This pinned a create with NO customer and NO schedule — the shape
    // that produced a plan nothing could ever run. `customerId`, `productId` and
    // `firstDeliveryAt` are all required now, because the engine places orders for an
    // account, for a product id, starting on a date. What is still optional is the note.
    await c.create({
      depotId: DEPOT,
      customerId: 'cu',
      customerName: 'c',
      productLabel: 'p',
      productId: 'pr',
      quantity: 1,
      cadence: 'WEEKLY',
      firstDeliveryAt: '2026-09-01',
    } as never);
    expect(svc.create).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: 'cu',
        productId: 'pr',
        firstDeliveryAt: new Date('2026-09-01'),
        note: null,
      }),
    );
    await c.create({
      depotId: DEPOT,
      customerId: 'cu',
      customerName: 'c',
      productLabel: 'p',
      productId: 'pr',
      quantity: 1,
      cadence: 'WEEKLY',
      firstDeliveryAt: ISO,
      note: 'n',
    } as never);
    expect(svc.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        customerId: 'cu',
        // D10: what the operator picks is the FIRST delivery, not a "next run" this
        // service then has to keep — the engine owns every date after it.
        firstDeliveryAt: new Date(ISO),
        note: 'n',
      }),
    );
    await c.pause(ID, user);
    expect(svc.pause).toHaveBeenCalledWith(ID);
    await c.resume(ID, user);
    expect(svc.resume).toHaveBeenCalledWith(ID);
  });
});

describe('SupplierController', () => {
  const svc = {
    create: jest.fn(),
    list: jest.fn(),
    get: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
  };
  const c = new SupplierController(svc as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  it('creates with defaults/optionals, lists and gets', async () => {
    await c.create({ depotId: DEPOT, name: 'n', code: 'c' } as never);
    expect(svc.create).toHaveBeenCalledWith(
      expect.objectContaining({ contactPhone: null, categories: [], onTimeRate: null }),
    );
    await c.create({
      depotId: DEPOT,
      name: 'n',
      code: 'c',
      contactPhone: '628',
      categories: ['x'],
      onTimeRate: 90,
    } as never);
    expect(svc.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ contactPhone: '628', categories: ['x'], onTimeRate: 90 }),
    );
    await c.list({ depotId: DEPOT } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT);
    await c.get(ID, user);
    expect(svc.get).toHaveBeenCalledWith(ID);
  });

  /*
   * CA-2-64: the directory was create-list-get and nothing else — a supplier typed wrong
   * was permanent. Both new routes read the record first, because that is where the depot
   * this caller must be allowed to touch comes from.
   */
  it('corrects and deletes, checking depot access from the record first', async () => {
    await c.update(ID, { name: 'Tirta Baru' } as never, user);
    expect(svc.get).toHaveBeenCalledWith(ID);
    expect(svc.update).toHaveBeenCalledWith(ID, { name: 'Tirta Baru' }, undefined);

    await c.remove(ID, user);
    expect(svc.remove).toHaveBeenCalledWith(ID);
  });
});

describe('WholesaleTierController', () => {
  const svc = {
    list: jest.fn(),
    create: jest.fn(),
    get: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
  };
  const c = new WholesaleTierController(svc as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  it('lists, creates with defaults/optionals, updates and removes', async () => {
    await c.list({ depotId: DEPOT } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT);
    await c.create({ depotId: DEPOT, label: 'l', minQty: 1, priceIdr: 100 } as never);
    expect(svc.create).toHaveBeenCalledWith(
      expect.objectContaining({ productId: null, maxQty: null }),
    );
    await c.create({
      depotId: DEPOT,
      productId: 'p',
      label: 'l',
      minQty: 1,
      maxQty: 10,
      priceIdr: 100,
    } as never);
    expect(svc.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ productId: 'p', maxQty: 10 }),
    );
    await c.update(ID, { priceIdr: 200 } as never, user);
    expect(svc.update).toHaveBeenCalledWith(ID, { priceIdr: 200 }, undefined);
    const res = await c.remove(ID, user);
    expect(svc.remove).toHaveBeenCalledWith(ID);
    expect(res).toEqual({ deleted: true });
  });
});

describe('PurchaseOrderController', () => {
  const svc = {
    create: jest.fn(),
    list: jest.fn(),
    get: jest.fn(),
    send: jest.fn(),
    receive: jest.fn(),
  };
  const c = new PurchaseOrderController(svc as never);
  beforeEach(() => {
    jest.clearAllMocks();
    svc.get.mockResolvedValue({ depotId: DEPOT });
  });

  it('creates with and without expectedAt, lists, gets, sends and receives', async () => {
    await c.create({ depotId: DEPOT, supplierId: 's', lines: [], shippingIdr: 0 } as never);
    expect(svc.create).toHaveBeenCalledWith(expect.objectContaining({ expectedAt: null }));
    await c.create({
      depotId: DEPOT,
      supplierId: 's',
      lines: [],
      shippingIdr: 0,
      expectedAt: ISO,
    } as never);
    expect(svc.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedAt: new Date(ISO) }),
    );
    await c.list({ depotId: DEPOT, status: 'DRAFT' } as never);
    expect(svc.list).toHaveBeenCalledWith(DEPOT, { status: 'DRAFT' });
    await c.get(ID, user);
    expect(svc.get).toHaveBeenCalledWith(ID);
    await c.send(ID, user);
    expect(svc.send).toHaveBeenCalledWith(ID);
    // CA-2-64: an empty body still means "everything outstanding", so the single Terima
    // button keeps working without sending a per-line map.
    await c.receive(ID, {} as never, user);
    expect(svc.receive).toHaveBeenCalledWith(ID, 'user-1', undefined, undefined);
    await c.receive(ID, { received: { 0: 40 } } as never, user);
    expect(svc.receive).toHaveBeenCalledWith(ID, 'user-1', { 0: 40 }, undefined);

    // CA-2-55: the shortfall reason rides the same call, keyed by the same line index.
    await c.receive(ID, { received: { 0: 40 }, notes: { 0: 'sisanya batal' } } as never, user);
    expect(svc.receive).toHaveBeenCalledWith(ID, 'user-1', { 0: 40 }, { 0: 'sisanya batal' });
  });
});

describe('Inventory controllers', () => {
  const inventory = {
    createLine: jest.fn(),
    listMovementsForDepot: jest.fn(),
    listForDepot: jest.fn(),
    consumeForOrder: jest.fn(),
    restockForOrder: jest.fn(),
    reserveForOrder: jest.fn(),
    releaseForOrder: jest.fn(),
    listLowStock: jest.fn(),
    wastageSummary: jest.fn(),
    get: jest.fn(),
    updateMeta: jest.fn(),
    adjust: jest.fn(),
    opname: jest.fn(),
    movements: jest.fn(),
  };
  const pricing = { resolvePrices: jest.fn() };
  const depotC = new DepotInventoryController(inventory as never, pricing as never);
  const itemC = new InventoryController(inventory as never);
  beforeEach(() => jest.clearAllMocks());

  it('creates a line with defaults and optionals', async () => {
    await depotC.create(DEPOT, { itemType: 'PRODUK', label: 'l', unit: 'pcs' } as never, user);
    expect(inventory.createLine).toHaveBeenCalledWith(
      DEPOT,
      expect.objectContaining({ productId: null, quantity: 0, minimumStock: 0, sellPrice: null }),
      'user-1',
      user,
    );
    await depotC.create(
      DEPOT,
      {
        itemType: 'PRODUK',
        productId: 'p',
        label: 'l',
        unit: 'pcs',
        quantity: 5,
        minimumStock: 2,
        sellPrice: 100,
      } as never,
      user,
    );
    expect(inventory.createLine).toHaveBeenLastCalledWith(
      DEPOT,
      expect.objectContaining({ productId: 'p', quantity: 5, sellPrice: 100 }),
      'user-1',
      user,
    );
  });

  it('resolves prices from a comma list and an empty query', async () => {
    await depotC.prices(DEPOT, 'a, b ,,c');
    expect(pricing.resolvePrices).toHaveBeenCalledWith(
      DEPOT,
      ['a', 'b', 'c'],
      expect.any(Date),
      [0],
    );
    await depotC.prices(DEPOT, undefined);
    expect(pricing.resolvePrices).toHaveBeenLastCalledWith(DEPOT, [], expect.any(Date), [0]);
  });

  it('parses wholesale quantities positionally and zeroes out junk', async () => {
    await depotC.prices(DEPOT, 'a,b,c', '10, 0 ,abc');
    expect(pricing.resolvePrices).toHaveBeenLastCalledWith(
      DEPOT,
      ['a', 'b', 'c'],
      expect.any(Date),
      [10, 0, 0],
    );
  });

  it('lists movements with defaults, explicit paging and rejects a reversed window', async () => {
    await depotC.movements(DEPOT, {} as never);
    expect(inventory.listMovementsForDepot).toHaveBeenCalledWith(
      DEPOT,
      expect.objectContaining({ from: undefined, to: undefined, page: 1, limit: 50 }),
    );
    await depotC.movements(DEPOT, {
      type: 'SALE',
      from: ISO,
      to: '2026-08-01T00:00:00.000Z',
      page: 2,
      limit: 5,
    } as never);
    expect(inventory.listMovementsForDepot).toHaveBeenLastCalledWith(
      DEPOT,
      expect.objectContaining({ page: 2, limit: 5 }),
    );
    expect(() =>
      depotC.movements(DEPOT, { from: '2026-08-01T00:00:00.000Z', to: ISO } as never),
    ).toThrow(BadRequestException);
  });

  it('lists lines and runs internal reserve/consume/release', async () => {
    await depotC.list(DEPOT, { itemType: 'PRODUK', lowStockOnly: true } as never);
    expect(inventory.listForDepot).toHaveBeenCalledWith(DEPOT, {
      itemType: 'PRODUK',
      lowStockOnly: true,
    });
    await depotC.consume(DEPOT, { orderId: 'o', items: [] } as never);
    expect(inventory.consumeForOrder).toHaveBeenCalledWith(DEPOT, 'o', [], 'order-service');
    await depotC.reserve(DEPOT, { orderId: 'o', items: [] } as never);
    expect(inventory.reserveForOrder).toHaveBeenCalledWith(DEPOT, 'o', [], 'order-service');
    await depotC.release(DEPOT, { orderId: 'o', items: [] } as never);
    expect(inventory.releaseForOrder).toHaveBeenCalledWith(DEPOT, 'o', []);
    await depotC.restock(DEPOT, { orderId: 'o', items: [] } as never);
    expect(inventory.restockForOrder).toHaveBeenCalledWith(DEPOT, 'o', [], 'order-service');
  });

  /**
   * Insight dashboard audit: `low-stock` with no depot named read "no filter", so a KEPALA_DEPOT,
   * MANAGER or SUPERVISOR (all hold `inventoryRead`) listed every depot's stock lines.
   * DepotScopeGuard only checks depots a request names.
   */
  describe('low-stock scope', () => {
    const manager = {
      sub: 'm-1',
      role: Role.MANAGER,
      depotId: null,
      depotIds: [DEPOT, ID],
    } as unknown as AuthenticatedUser;
    const kepala = { sub: 'k-1', role: Role.KEPALA_DEPOT, depotId: DEPOT } as AuthenticatedUser;

    it('narrows a resolved-set role to its own depots when none is named', async () => {
      await itemC.lowStock(undefined, undefined, manager);
      expect(inventory.listLowStock).toHaveBeenCalledWith([DEPOT, ID]);
    });

    it('narrows a depot-locked role to its single depot when none is named', async () => {
      await itemC.lowStock(undefined, undefined, kepala);
      expect(inventory.listLowStock).toHaveBeenCalledWith([DEPOT]);
    });

    it('keeps a named depot (the guard already refused one outside the set)', async () => {
      await itemC.lowStock(ID, undefined, manager);
      expect(inventory.listLowStock).toHaveBeenCalledWith([ID]);
      await itemC.lowStock(undefined, `${DEPOT}, ${ID}`, manager);
      expect(inventory.listLowStock).toHaveBeenLastCalledWith([DEPOT, ID]);
    });

    it('refuses a scoped account with no depots instead of listing everything', () => {
      const none = { ...manager, depotIds: [] } as unknown as AuthenticatedUser;
      expect(() => itemC.lowStock(undefined, undefined, none)).toThrow(ForbiddenException);
      expect(inventory.listLowStock).not.toHaveBeenCalled();
    });

    it('leaves head office unfiltered', async () => {
      await itemC.lowStock(undefined, undefined, user);
      expect(inventory.listLowStock).toHaveBeenCalledWith(undefined);
    });
  });

  it('handles low-stock, wastage (with/without dates), get, update, adjust, opname and per-line movements', async () => {
    await itemC.lowStock(DEPOT, undefined, user);
    expect(inventory.listLowStock).toHaveBeenCalledWith([DEPOT]);
    await itemC.wastage({ depotId: DEPOT } as never);
    expect(inventory.wastageSummary).toHaveBeenCalledWith(DEPOT, undefined, undefined);
    await itemC.wastage({ depotId: DEPOT, from: ISO, to: ISO } as never);
    expect(inventory.wastageSummary).toHaveBeenLastCalledWith(DEPOT, new Date(ISO), new Date(ISO));
    await itemC.get(ID, user);
    expect(inventory.get).toHaveBeenCalledWith(ID, user);
    await itemC.update(ID, { label: 'x' } as never, user);
    expect(inventory.updateMeta).toHaveBeenCalledWith(ID, { label: 'x' }, user);
    await itemC.adjust(ID, { delta: 3 } as never, user, 'Bearer t');
    expect(inventory.adjust).toHaveBeenCalledWith(ID, 3, null, 'user-1', 'Bearer t', user);
    await itemC.adjust(ID, { delta: 3, reason: 'r' } as never, user, 'Bearer t');
    expect(inventory.adjust).toHaveBeenLastCalledWith(ID, 3, 'r', 'user-1', 'Bearer t', user);
    await itemC.opname(ID, { countedQuantity: 9 } as never, user, 'Bearer t');
    expect(inventory.opname).toHaveBeenCalledWith(ID, 9, null, 'user-1', 'Bearer t', user);
    await itemC.opname(ID, { countedQuantity: 9, reason: 'r' } as never, user, 'Bearer t');
    expect(inventory.opname).toHaveBeenLastCalledWith(ID, 9, 'r', 'user-1', 'Bearer t', user);
    await itemC.movements(ID, user);
    expect(inventory.movements).toHaveBeenCalledWith(ID, user);
  });
});
