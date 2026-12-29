import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticatedUser, DepotScopeGuard, Role, RolesGuard } from '@hydromart/platform';

import { PayoutConfigService } from '../../src/config/payout-config.service';
import { EarningRuleController } from '../../src/modules/earning-rule.controller';
import { CourierPayoutService } from '../../src/application/services/courier-payout.service';
import { ApplyEarningRuleDto } from '../../src/modules/dto/earning-rule.dto';

describe('EarningRuleController', () => {
  const hq = { sub: 'hq-1', role: 'FINANCE' } as unknown as AuthenticatedUser;
  const payout = {
    listEarningRules: jest.fn().mockResolvedValue([]),
    applyEarningRule: jest.fn().mockResolvedValue({ id: 'r1' }),
    deleteScheduledRule: jest.fn(),
  };
  const controller = new EarningRuleController(
    payout as unknown as CourierPayoutService,
    { businessTimeZone: 'Asia/Jakarta' } as unknown as PayoutConfigService,
  );
  afterEach(() => jest.clearAllMocks());

  it('list delegates to listEarningRules', async () => {
    await controller.list(hq);
    expect(payout.listEarningRules).toHaveBeenCalledWith(hq);
  });

  it('apply maps dto with provided depotId + Date', async () => {
    await controller.apply({
      depotId: 'd1',
      baseFare: 5000,
      peakBonus: 2000,
      onTimeBonus: 1000,
      peakStartHour: 17,
      peakEndHour: 20,
      effectiveDate: '2026-08-01',
    } as ApplyEarningRuleDto, hq);
    expect(payout.applyEarningRule).toHaveBeenCalledWith({
      createdBy: 'hq-1',
      depotId: 'd1',
      baseFare: 5000,
      peakBonus: 2000,
      onTimeBonus: 1000,
      peakStartHour: 17,
      peakEndHour: 20,
      monthlyTarget: 0,
      tiers: [],
      // date-only = start of that day in WIB (17:00Z the day before), not 00:00Z
      effectiveDate: new Date('2026-07-31T17:00:00.000Z'),
    });
  });

  it('apply falls back to null depotId when omitted', async () => {
    await controller.apply({
      baseFare: 5000,
      peakBonus: 2000,
      onTimeBonus: 1000,
      peakStartHour: 17,
      peakEndHour: 20,
      effectiveDate: '2026-08-01',
    } as ApplyEarningRuleDto, hq);
    expect(payout.applyEarningRule).toHaveBeenCalledWith(
      expect.objectContaining({ depotId: null }),
    );
  });

  it('keeps a full ISO timestamp as the instant it is', async () => {
    await controller.apply({
      baseFare: 1, peakBonus: 1, onTimeBonus: 1, peakStartHour: 1, peakEndHour: 2,
      effectiveDate: '2026-08-01T00:00:00.000Z',
    } as ApplyEarningRuleDto, hq);
    expect(payout.applyEarningRule).toHaveBeenCalledWith(
      expect.objectContaining({ effectiveDate: new Date('2026-08-01T00:00:00.000Z') }),
    );
  });

  // Owner decision 2026-12-29: a franchise owner sets courier pay at the depots they own.
  describe('for a franchise owner', () => {
    const OWN = '00000000-0000-4000-8000-00000000000a';
    const OTHER = '00000000-0000-4000-8000-00000000000b';
    const as = (role: Role) =>
      ({ sub: 'u1', role, phone: null, depotIds: [OWN] }) as unknown as AuthenticatedUser;
    const rule = (depotId?: string) =>
      ({ depotId, baseFare: 1, peakBonus: 1, onTimeBonus: 1, peakStartHour: 1, peakEndHour: 2, effectiveDate: '2026-08-01' }) as ApplyEarningRuleDto;
    const enter = async (method: 'list' | 'apply' | 'remove', user: AuthenticatedUser, body: object = {}) => {
      const context = {
        getHandler: () => EarningRuleController.prototype[method],
        getClass: () => EarningRuleController,
        switchToHttp: () => ({ getRequest: () => ({ params: {}, query: {}, body, user }) }),
      } as unknown as ExecutionContext;
      const reflector = new Reflector();
      return (
        new RolesGuard(reflector).canActivate(context) &&
        (await new DepotScopeGuard(reflector).canActivate(context))
      );
    };

    it('opens the three routes to them and to no depot role', async () => {
      for (const method of ['list', 'apply', 'remove'] as const) {
        await expect(enter(method, as(Role.FRANCHISE_OWNER))).resolves.toBe(true);
        for (const role of [Role.STAFF_DEPOT, Role.KEPALA_DEPOT, Role.MANAGER]) {
          await expect(enter(method, as(role))).rejects.toThrow(ForbiddenException);
        }
      }
      await expect(enter('apply', as(Role.FRANCHISE_OWNER), rule(OTHER))).rejects.toThrow(ForbiddenException);
    });

    it('writes the pay of their own depot, never another’s nor the network default', async () => {
      const owner = as(Role.FRANCHISE_OWNER);
      await controller.apply(rule(OWN), owner);
      expect(payout.applyEarningRule).toHaveBeenCalledTimes(1);
      expect(() => controller.apply(rule(OTHER), owner)).toThrow(ForbiddenException);
      expect(() => controller.apply(rule(), owner)).toThrow(ForbiddenException);
      expect(payout.applyEarningRule).toHaveBeenCalledTimes(1);
      await controller.remove('r1', owner);
      expect(payout.deleteScheduledRule).toHaveBeenCalledWith('r1', owner);
    });
  });
});
