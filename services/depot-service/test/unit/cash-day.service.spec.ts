import { BadRequestException } from '@nestjs/common';

import { CashDaySourcesPort } from '../../src/application/ports/cash-day-sources.port';
import { DepotRepository } from '../../src/application/ports/depot.repository';
import { CashDayService } from '../../src/application/services/cash-day.service';
import { DepotConfigService } from '../../src/config/depot-config.service';
import { DepotNotFoundError } from '../../src/domain/errors';

const DEPOT = 'depot-1';

function make(over: Partial<CashDaySourcesPort> = {}, depotExists = true) {
  const sources = {
    collected: jest.fn().mockResolvedValue([
      { depotId: DEPOT, channel: 'counter', method: 'CASH', amountIdr: 100_000, count: 3 },
    ]),
    approvedClaims: jest.fn().mockResolvedValue([
      { id: 'c-1', category: 'FUEL', amountIdr: 30_000, description: 'Bensin', reviewedAt: '2026-12-30T02:00:00.000Z' },
    ]),
    approvedKasbon: jest.fn().mockResolvedValue([]),
    ...over,
  };
  const depots = { exists: jest.fn().mockResolvedValue(depotExists) } as unknown as DepotRepository;
  const config = { businessTimeZone: 'Asia/Jakarta' } as unknown as DepotConfigService;
  return { sources, depots, svc: new CashDayService(depots, sources as CashDaySourcesPort, config) };
}

describe('CashDayService', () => {
  /*
   * H-16: `2026-12-30T00:00:00.000Z` is 07:00 WIB. The day a depot counts starts at WIB midnight,
   * and the window is half-open so the next midnight belongs to the next day alone.
   */
  it('asks every source for the WIB day, half-open, and for this depot', async () => {
    const { svc, sources } = make();
    const day = await svc.day(DEPOT, '2026-12-30');

    const from = new Date('2026-12-29T17:00:00.000Z');
    const to = new Date('2026-12-30T17:00:00.000Z');
    expect(sources.collected).toHaveBeenCalledWith(DEPOT, from, to);
    expect(sources.approvedClaims).toHaveBeenCalledWith(DEPOT, from, to);
    expect(sources.approvedKasbon).toHaveBeenCalledWith(DEPOT, from, to);
    expect(day).toMatchObject({
      depotId: DEPOT,
      date: '2026-12-30',
      netIdr: 70_000,
      cashToDepositIdr: 70_000,
    });
  });

  // Sales rows carry the depot id as stored and are matched as text: an id typed in capitals
  // would match none of them and answer "nothing was sold" as a number.
  it('reads the depot by its stored (lower-case) id, however the id was typed', async () => {
    const depot = '11111111-aaaa-4bbb-8ccc-dddddddddddd';
    const { svc, sources, depots } = make({
      collected: jest.fn().mockResolvedValue([
        { depotId: depot, channel: 'counter', method: 'CASH', amountIdr: 100_000, count: 3 },
      ]),
    });
    const day = await svc.day(depot.toUpperCase(), '2026-12-30');
    expect(depots.exists).toHaveBeenCalledWith(depot);
    expect(sources.collected).toHaveBeenCalledWith(depot, expect.any(Date), expect.any(Date));
    expect(day.depotId).toBe(depot);
    expect(day.cashIn?.totalIdr).toBe(100_000);
  });

  it('a source that fails leaves its figure unknown and the rest readable', async () => {
    const { svc } = make({ approvedKasbon: jest.fn().mockResolvedValue(null) });
    const day = await svc.day(DEPOT, '2026-12-30');
    expect(day.cashIn?.totalIdr).toBe(100_000);
    expect(day.out).toBeNull();
    expect(day.cashToDepositIdr).toBeNull();
  });

  it('refuses a depot that does not exist before asking anybody', async () => {
    const { svc, sources } = make({}, false);
    await expect(svc.day(DEPOT, '2026-12-30')).rejects.toBeInstanceOf(DepotNotFoundError);
    expect(sources.collected).not.toHaveBeenCalled();
  });

  // 2026-02-30 parses (as 2 March): it would answer with another day's money under this date.
  it.each(['2026-02-30', '2026-13-01', 'kemarin', '2026-12-3'])(
    'refuses %p, which is not a calendar day',
    async (date) => {
      const { svc, sources } = make();
      await expect(svc.day(DEPOT, date)).rejects.toBeInstanceOf(BadRequestException);
      expect(sources.collected).not.toHaveBeenCalled();
    },
  );
});
