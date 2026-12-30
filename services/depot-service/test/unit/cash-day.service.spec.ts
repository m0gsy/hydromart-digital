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
  // The day's notas, read only when courier ongkir is asked for.
  const closing = { sales: jest.fn().mockResolvedValue(null) };
  return {
    sources,
    depots,
    closing,
    svc: new CashDayService(depots, sources as CashDaySourcesPort, config, closing as never),
  };
}

/** A delivered nota naming its courier, as order-service's closing read answers it. */
const delivered = (id: string, driverId: string | null, deliveryFeeIdr: number, countsAsSale = true) => ({
  id,
  countsAsSale,
  driverId,
  driverName: driverId ? 'Kurir Satu' : null,
  deliveryFeeIdr,
  items: [{ productName: 'Air Galon 19L', unitPriceIdr: 8000, quantity: 2, lineTotalIdr: 16000, isGallon: true }],
});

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

/*
 * Owner decision 2026-12-30: courier ongkir is paid in cash every night. The closing report
 * always counts it; the cash book counts it only when its screen asks, so the screen that is
 * live keeps its answer until the new one ships.
 */
describe('CashDayService: courier ongkir', () => {
  it('is not read and not counted unless asked for', async () => {
    const { svc, closing } = make();
    const day = await svc.day(DEPOT, '2026-12-30');
    expect(closing.sales).not.toHaveBeenCalled();
    expect(day.out).not.toHaveProperty('ongkirIdr');
    expect(day.cashToDepositIdr).toBe(70_000);
  });

  it('asked for: the fees of the live notas that name a courier leave the till', async () => {
    const { svc, closing } = make();
    closing.sales.mockResolvedValue({
      notas: [
        delivered('n1', 'kurir-1', 2000),
        delivered('n2', 'kurir-1', 3000),
        // a cancelled nota and one with no courier pay nobody
        delivered('n3', 'kurir-1', 9000, false),
        delivered('n4', null, 4000),
      ],
    });
    const day = await svc.day(DEPOT, '2026-12-30', true);
    expect(closing.sales).toHaveBeenCalledWith(DEPOT, '2026-12-30');
    expect(day.out).toMatchObject({ totalIdr: 35_000, fuelIdr: 30_000, ongkirIdr: 5_000 });
    expect(day.out?.items.at(-1)).toEqual({ kind: 'ONGKIR', id: 'kurir-1', label: 'Kurir Satu', amountIdr: 5_000, at: null });
    expect(day.cashToDepositIdr).toBe(65_000);
  });

  it('asked for and the notas could not be read: what went out is unknown, not "no ongkir"', async () => {
    const { svc } = make();
    const day = await svc.day(DEPOT, '2026-12-30', true);
    expect(day.cashIn?.totalIdr).toBe(100_000);
    expect(day.out).toBeNull();
    expect(day.cashToDepositIdr).toBeNull();
  });
});
