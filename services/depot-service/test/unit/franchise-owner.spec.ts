import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticatedUser, DepotScopeGuard, Role, RolesGuard } from '@hydromart/platform';

import { PricingAdjustType } from '../../src/domain/pricing-rule';
import { ApprovalController } from '../../src/modules/approval.controller';
import { DailyCloseController } from '../../src/modules/daily-close.controller';
import { DepotController } from '../../src/modules/depot.controller';
import { DepotFixedCostController } from '../../src/modules/depot-fixed-cost.controller';
import { MonthlyCloseController } from '../../src/modules/monthly-close.controller';
import { DepotPriceOverrideController, PriceOverrideController } from '../../src/modules/price-override.controller';
import { PricingController } from '../../src/modules/pricing.controller';
import { QualityHoldController } from '../../src/modules/quality-hold.controller';
import { SettingsController } from '../../src/modules/settings.controller';

/*
 * Owner decision 2026-12-29: a franchise owner runs their own depot, with no head-office approval.
 * Every door opened for them is tried twice here, at a depot they own and at one they do not, through
 * the two guards the service really installs.
 */
const OWN = '00000000-0000-4000-8000-00000000000a';
const OTHER = '00000000-0000-4000-8000-00000000000b';

const as = (role: Role, depotIds: string[] = [OWN]): AuthenticatedUser =>
  ({ sub: `${role}-1`, role, phone: null, depotIds }) as unknown as AuthenticatedUser;
const owner = (): AuthenticatedUser => as(Role.FRANCHISE_OWNER);

type Parts = { params?: object; query?: object; body?: object };

/** Runs a route's real guards, in the order the service installs them. */
async function enter(
  controller: { prototype: object },
  method: string,
  user: AuthenticatedUser,
  parts: Parts = {},
): Promise<boolean> {
  const request = { params: {}, query: {}, body: {}, ...parts, user };
  const context = {
    getHandler: () => (controller.prototype as Record<string, unknown>)[method],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  const reflector = new Reflector();
  return (
    new RolesGuard(reflector).canActivate(context) &&
    (await new DepotScopeGuard(reflector).canActivate(context))
  );
}

describe('the franchise owner at their own depot', () => {
  const at = (depotId: string): Parts => ({ params: { depotId } });

  it.each([
    ['reopens a day', DailyCloseController, 'reopen', at],
    ['reopens a month', MonthlyCloseController, 'reopen', at],
    ['ends a quality hold', QualityHoldController, 'end', at],
    ['closes the depot', DepotController, 'remove', at],
    ['opens it again', DepotController, 'reactivate', at],
    ['reads fixed costs', DepotFixedCostController, 'list', (depotId: string) => ({ query: { depotId } })],
    ['writes a price rule', PricingController, 'create', at],
    ['sets a product price', DepotPriceOverrideController, 'propose', at],
    ['imports prices', DepotPriceOverrideController, 'import', at],
    ['writes a depot setting', SettingsController, 'put', (depotId: string) => ({ body: { depotId } })],
  ] as const)('%s there, and nowhere else', async (_what, controller, method, where) => {
    await expect(enter(controller, method, owner(), where(OWN))).resolves.toBe(true);
    await expect(enter(controller, method, owner(), where(OTHER))).rejects.toThrow(ForbiddenException);
  });

  it('opens the fixed-cost import, whose rows are fenced one by one in the service', async () => {
    await expect(enter(DepotFixedCostController, 'import', owner())).resolves.toBe(true);
  });

  it.each([
    [DailyCloseController, 'reopen'],
    [MonthlyCloseController, 'reopen'],
    [QualityHoldController, 'end'],
    [DepotController, 'remove'],
    [DepotController, 'reactivate'],
    [DepotFixedCostController, 'list'],
    [DepotFixedCostController, 'import'],
  ] as const)('leaves %p %s closed to the depot roles it was closed to', async (controller, method) => {
    for (const role of [Role.STAFF_DEPOT, Role.KEPALA_DEPOT, Role.MANAGER, Role.CUSTOMER]) {
      await expect(enter(controller, method, as(role), at(OWN))).rejects.toThrow(ForbiddenException);
    }
  });

  it('does not open head office’s price queue, which lists every depot', async () => {
    for (const method of ['list', 'countByProduct', 'approve', 'reject']) {
      await expect(enter(PriceOverrideController, method, owner())).rejects.toThrow(ForbiddenException);
    }
  });
});

describe('what the owner is excused from, and only at a depot they own', () => {
  it('reopening asserts the depot in the handler too', async () => {
    const service = { reopen: jest.fn().mockResolvedValue({ id: 'c1' }) };
    const day = new DailyCloseController(service as never, {} as never);
    const month = new MonthlyCloseController(service as never);
    await day.reopen(OWN, { businessDate: '2026-12-01' }, owner());
    await month.reopen(OWN, { businessMonth: '2026-12' }, owner());
    expect(service.reopen).toHaveBeenCalledTimes(2);
    expect(() => day.reopen(OTHER, { businessDate: '2026-12-01' }, owner())).toThrow(ForbiddenException);
    expect(() => month.reopen(OTHER, { businessMonth: '2026-12' }, owner())).toThrow(ForbiddenException);
    expect(service.reopen).toHaveBeenCalledTimes(2);
  });

  describe('deciding a variance they raised', () => {
    const service = { get: jest.fn(), decide: jest.fn() };
    const controller = new ApprovalController(service as never);
    beforeEach(() => jest.clearAllMocks());

    it('says so to the service for the owner, and for nobody else', async () => {
      service.get.mockResolvedValue({ depotId: OWN });
      await controller.decide('a1', { decision: 'APPROVE' } as never, owner());
      expect(service.decide).toHaveBeenLastCalledWith('a1', 'APPROVE', null, 'FRANCHISE_OWNER-1', true);
      for (const role of [Role.MANAGER, Role.SUPER_ADMIN]) {
        await controller.decide('a1', { decision: 'APPROVE' } as never, as(role));
        expect(service.decide).toHaveBeenLastCalledWith('a1', 'APPROVE', null, `${role}-1`, false);
      }
    });

    it('is refused at another depot', async () => {
      service.get.mockResolvedValue({ depotId: OTHER });
      await expect(
        controller.decide('a1', { decision: 'APPROVE' } as never, owner()),
      ).rejects.toThrow(ForbiddenException);
      expect(service.decide).not.toHaveBeenCalled();
    });
  });

  describe('the settings head office keeps from a depot manager', () => {
    const service = { put: jest.fn(), reset: jest.fn() };
    const controller = new SettingsController(service as never);
    beforeEach(() => jest.clearAllMocks());
    const bar = (depotId?: string, scope = 'DEPOT') =>
      ({ key: 'approvalAutoPassIdr', scope, depotId, value: 500_000 }) as never;

    it('are the owner’s at their own depot, for a write and for a reset', async () => {
      await controller.put(bar(OWN), owner());
      await controller.reset(bar(OWN), owner());
      expect(service.put).toHaveBeenCalledTimes(1);
      expect(service.reset).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['another depot', bar(OTHER)],
      ['no depot named', bar(undefined)],
      ['the network default', bar(undefined, 'GLOBAL')],
      ['the network default with their depot named beside it', bar(OWN, 'GLOBAL')],
    ])('are refused for %s', async (_where, dto) => {
      await expect(controller.put(dto, owner())).rejects.toThrow(ForbiddenException);
      await expect(controller.reset(dto, owner())).rejects.toThrow(ForbiddenException);
      expect(service.put).not.toHaveBeenCalled();
      expect(service.reset).not.toHaveBeenCalled();
    });

    // The rate is what customers get back for a gallon they paid a deposit on: their money.
    it('do not include the gallon deposit', async () => {
      const deposit = { key: 'gallonDepositIdr', scope: 'DEPOT', depotId: OWN, value: 0 } as never;
      await expect(controller.put(deposit, owner())).rejects.toThrow(ForbiddenException);
      await expect(controller.reset(deposit, owner())).rejects.toThrow(ForbiddenException);
      expect(service.put).not.toHaveBeenCalled();
      expect(service.reset).not.toHaveBeenCalled();
    });

    it('stay closed to a manager of the depot', async () => {
      await expect(controller.put(bar(OWN), as(Role.MANAGER))).rejects.toThrow(ForbiddenException);
    });
  });

  describe('the ceiling on a direct price', () => {
    const service = { create: jest.fn(), get: jest.fn(), update: jest.fn() };
    const controller = new PricingController(
      service as never,
      { businessTimeZone: 'Asia/Jakarta' } as never,
    );
    beforeEach(() => jest.clearAllMocks());

    it.each([
      ['an absolute price', { adjustType: PricingAdjustType.ABSOLUTE, value: 15_000 }],
      ['a rupiah step', { adjustType: PricingAdjustType.FIXED, value: -3_000 }],
      ['a percent past the ceiling', { adjustType: PricingAdjustType.PERCENT, value: -60 }],
    ])('does not hold the owner back from %s', async (_what, rule) => {
      await controller.create(OWN, rule as never, owner());
      expect(service.create).toHaveBeenCalledTimes(1);
      service.get.mockResolvedValue({ depotId: OWN, ...rule });
      await controller.update('r1', rule as never, owner());
      expect(service.update).toHaveBeenCalledTimes(1);
    });

    it('another depot’s prices stay out of reach, by depot and by rule id', async () => {
      const rule = { adjustType: PricingAdjustType.PERCENT, value: 5 } as never;
      await expect(controller.create(OTHER, rule, owner())).rejects.toThrow(ForbiddenException);
      service.get.mockResolvedValue({ depotId: OTHER });
      await expect(controller.update('r1', rule, owner())).rejects.toThrow(ForbiddenException);
      expect(service.create).not.toHaveBeenCalled();
      expect(service.update).not.toHaveBeenCalled();
    });
  });

  describe('a product price', () => {
    const service = { propose: jest.fn(), importProposals: jest.fn() };
    const controller = new DepotPriceOverrideController(service as never);
    const row = {
      productId: 'p1',
      productName: 'Galon',
      currentPrice: 20_000,
      adjustType: PricingAdjustType.ABSOLUTE,
      value: 12_000,
    };
    beforeEach(() => jest.clearAllMocks());

    it('is applied at once for the owner, and still a proposal for a manager', async () => {
      await controller.propose(owner(), OWN, row as never);
      await controller.import(owner(), OWN, { rows: [row] } as never);
      expect(service.propose.mock.calls[0]![3]).toBe(true);
      expect(service.importProposals.mock.calls[0]![3]).toBe(true);
      await controller.propose(as(Role.MANAGER), OWN, row as never);
      await controller.import(as(Role.MANAGER), OWN, { rows: [row] } as never);
      expect(service.propose.mock.calls[1]![3]).toBe(false);
      expect(service.importProposals.mock.calls[1]![3]).toBe(false);
    });

    it('is refused at another depot', () => {
      expect(() => controller.propose(owner(), OTHER, row as never)).toThrow(ForbiddenException);
      expect(() => controller.import(owner(), OTHER, { rows: [row] } as never)).toThrow(ForbiddenException);
    });
  });
});
