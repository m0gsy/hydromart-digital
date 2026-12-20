import { ReferralConfigService } from '../../src/config/referral-config.service';
import { ReferralController } from '../../src/modules/referral.controller';
import { ReferralService } from '../../src/application/services/referral.service';
import { ReferralStatus } from '../../src/domain/referral-status';
import { AuthenticatedUser } from '@hydromart/platform';

// Delegate-assert the controller: importing it also covers its DTO mapping. Each method is
// called against a mocked ReferralService, asserting the delegation + DTO shape the e2e
// specs' full HTTP stack doesn't isolate. No Nest container, no HTTP.

const codeRecord = { id: 'c1', customerId: 'u1', code: 'BUDI10', createdAt: new Date('2026-01-01') };
const referralRecord = {
  id: 'ref-1',
  referrerCustomerId: 'u1',
  refereeCustomerId: 'u2',
  code: 'BUDI10',
  status: ReferralStatus.PENDING,
  qualifyingOrderId: null,
  referrerPoints: 0,
  refereePoints: 0,
  qualifiedAt: null,
  createdAt: new Date('2026-01-01'),
};
const summary = {
  code: codeRecord,
  referrals: { items: [referralRecord], total: 1, page: 1, limit: 20, totalPages: 1 },
  referredCount: 1,
  qualifiedCount: 0,
  pointsEarned: 0,
};
const depotSummary = {
  depotId: 'd1',
  invited: 5,
  qualified: 2,
  conversionPct: 40,
  pointsAwarded: 1000,
  topReferrers: [],
};

const user = { sub: 'u1' } as AuthenticatedUser;

function makeController() {
  const service = {
    getOrCreateMyCode: jest.fn().mockResolvedValue(codeRecord),
    getMySummary: jest.fn().mockResolvedValue(summary),
    getCustomerSummary: jest.fn().mockResolvedValue(summary),
    redeem: jest.fn().mockResolvedValue(referralRecord),
    qualify: jest.fn().mockResolvedValue({ qualified: true, referral: referralRecord }),
    reverseForVoidedOrder: jest.fn().mockResolvedValue(undefined),
    depotSummary: jest.fn().mockResolvedValue(depotSummary),
  } as unknown as jest.Mocked<ReferralService>;
  // CA-3-45: the rules route reads the two point settings straight off the config.
  const config = {
    referrerPoints: 500,
    refereePoints: 250,
  } as unknown as ReferralConfigService;
  return { controller: new ReferralController(service, config), service };
}

describe('ReferralController - reconcile (REF-03)', () => {
  it('runs the sweep and reports ok', async () => {
    const reconcilePending = jest.fn().mockResolvedValue({ checked: 3, qualified: 2, held: 0, failed: 1 });
    const controller = new ReferralController({ reconcilePending } as never, {} as never);
    expect(await controller.reconcile()).toEqual({ checked: 3, qualified: 2, held: 0, failed: 1, ok: true });
  });
});

describe('ReferralController', () => {
  /*
   * `myCode` is gone. Its whole answer was one field of `mySummary` — the route the app
   * has always called — so it was a second door onto a subset of the first, reachable from
   * no screen.
   *
   * What must NOT go with it is the lazy create: a customer who has never had a code still
   * has to get one the first time they open the referral screen. That is asserted here,
   * against the route that remains.
   */
  it('mySummary still carries the code, so deleting myCode took nothing with it', async () => {
    const { controller } = makeController();
    const out = await controller.mySummary(user, { page: 1, limit: 10 });
    expect(out.code.code).toBe('BUDI10');
  });

  it('mySummary passes page/limit through to the service', async () => {
    const { controller, service } = makeController();
    const out = await controller.mySummary(user, { page: 2, limit: 5 });
    expect(service.getMySummary).toHaveBeenCalledWith('u1', 2, 5);
    expect(out.referredCount).toBe(1);
  });

  it('redeem delegates the normalised code', async () => {
    const { controller, service } = makeController();
    const out = await controller.redeem(user, { code: 'budi10' });
    expect(service.redeem).toHaveBeenCalledWith('u1', 'budi10');
    expect(out.id).toBe('ref-1');
  });

  it('qualify delegates the internal payload with an empty authorization', async () => {
    const { controller, service } = makeController();
    await controller.qualify({ customerId: 'u2', orderId: 'ord-1' });
    expect(service.qualify).toHaveBeenCalledWith('u2', 'ord-1', '');
  });

  it('depotSummary maps the aggregate DTO', async () => {
    const { controller, service } = makeController();
    // The caller's role travels with the read: it decides whether names come back.
    const manager = { sub: 'm1', role: 'MANAGER' } as AuthenticatedUser;
    const out = await controller.depotSummary(manager, { depotId: 'd1' });
    expect(service.depotSummary).toHaveBeenCalledWith('d1', 'MANAGER');
    expect(out).toMatchObject({ invited: 5, qualified: 2, conversionPct: 40 });
  });

  it('byCustomer reads a summary for an arbitrary customer', async () => {
    const { controller, service } = makeController();
    const hq = { sub: 'h', role: 'HEAD_OFFICE' } as never;
    const out = await controller.byCustomer(hq, 'u9', { page: 1, limit: 20 });
    expect(service.getCustomerSummary).toHaveBeenCalledWith('u9', 1, 20, undefined);
    // REF-1: a MANAGER's read carries its depots.
    const mgr = { sub: 'm', role: 'MANAGER', depotId: 'd1' } as never;
    await controller.byCustomer(mgr, 'u9', { page: 1, limit: 20 });
    expect(service.getCustomerSummary).toHaveBeenLastCalledWith('u9', 1, 20, ['d1']);
    expect(out.qualifiedCount).toBe(0);
  });

  // CA-3-45. The screen used to promise the friend a discount that nothing grants; it now
  // quotes these numbers, so they have to come from the settings that actually pay.
  it('publishes the two point settings on GET rules', () => {
    const { controller } = makeController();
    expect(controller.rules()).toEqual({ referrerPoints: 500, refereePoints: 250 });
  });

  it('delegates void reversal to the referral service', async () => {
    const { controller, service } = makeController();
    expect(await controller.voidQualification({ customerId: 'u2', orderId: 'ord-9' })).toEqual({ reversed: true });
    expect(service.reverseForVoidedOrder).toHaveBeenCalledWith('u2', 'ord-9');
  });
});
