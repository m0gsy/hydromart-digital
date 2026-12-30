import {
  ApprovedClaim,
  ApprovedKasbon,
  CollectedRow,
  composeCashDay,
} from '../../src/domain/cash-day';

/*
 * The cash book's day (owner decision 2026-12-30):
 *   Kas bersih               = (Masuk tunai + QRIS/Transfer) - Keluar
 *   Tunai yang harus disetor = Masuk tunai - Keluar
 * and a figure whose source could not be read is null, never 0: a zero here is cash somebody
 * is told they need not hand in.
 */

const DEPOT = 'depot-1';
const DAY = '2026-12-30';

const row = (over: Partial<CollectedRow>): CollectedRow => ({
  depotId: DEPOT,
  channel: 'counter',
  method: 'CASH',
  amountIdr: 0,
  count: 1,
  ...over,
});
const claim = (over: Partial<ApprovedClaim>): ApprovedClaim => ({
  id: 'c-1',
  category: 'FUEL',
  amountIdr: 30_000,
  description: 'Bensin',
  reviewedAt: '2026-12-30T02:00:00.000Z',
  ...over,
});
const kasbon = (over: Partial<ApprovedKasbon>): ApprovedKasbon => ({
  id: 'k-1',
  employeeName: 'Budi',
  amountIdr: 50_000,
  decidedAt: '2026-12-30T04:00:00.000Z',
  ...over,
});

describe('composeCashDay', () => {
  it('adds the day up: cash in, non-cash in, approvals out, the net and the cash to hand in', () => {
    const day = composeCashDay(DEPOT, DAY, {
      collected: [
        row({ channel: 'counter', method: 'CASH', amountIdr: 433_000, count: 30 }),
        row({ channel: 'delivery', method: 'CASH', amountIdr: 20_000, count: 1 }),
        row({ channel: 'counter', method: 'QRIS', amountIdr: 72_000, count: 4 }),
      ],
      claims: [
        claim({ id: 'c-1', category: 'FUEL', amountIdr: 30_000 }),
        claim({ id: 'c-2', category: 'OTHER', amountIdr: 20_000, description: 'Tambal ban' }),
      ],
      kasbon: [kasbon({})],
    });

    expect(day.depotId).toBe(DEPOT);
    expect(day.date).toBe(DAY);
    expect(day.cashIn).toEqual({ totalIdr: 453_000, counterIdr: 433_000, deliveryIdr: 20_000, count: 31 });
    expect(day.nonCash).toEqual({
      totalIdr: 72_000,
      qrisIdr: 72_000,
      transferIdr: 0,
      otherIdr: 0,
      count: 4,
    });
    expect(day.out).toMatchObject({ totalIdr: 100_000, fuelIdr: 30_000, kasbonIdr: 50_000, otherIdr: 20_000 });
    expect(day.netIdr).toBe(453_000 + 72_000 - 100_000);
    expect(day.cashToDepositIdr).toBe(453_000 - 100_000);
  });

  it('puts transfer in its own line, and e-wallet and virtual account together', () => {
    const day = composeCashDay(DEPOT, DAY, {
      collected: [
        row({ channel: 'delivery', method: 'TRANSFER', amountIdr: 100_000, count: 2 }),
        row({ channel: 'delivery', method: 'EWALLET', amountIdr: 10_000, count: 1 }),
        row({ channel: 'counter', method: 'VA', amountIdr: 5_000, count: 1 }),
        row({ channel: 'counter', method: 'QRIS', amountIdr: 7_000, count: 1 }),
      ],
      claims: [],
      kasbon: [],
    });
    expect(day.cashIn).toEqual({ totalIdr: 0, counterIdr: 0, deliveryIdr: 0, count: 0 });
    expect(day.nonCash).toEqual({
      totalIdr: 122_000,
      qrisIdr: 7_000,
      transferIdr: 100_000,
      otherIdr: 15_000,
      count: 5,
    });
    expect(day.netIdr).toBe(122_000);
    // Nothing was taken in cash, so there is nothing to hand in.
    expect(day.cashToDepositIdr).toBe(0);
  });

  it("never adds another depot's money, whatever the payment read answered", () => {
    const day = composeCashDay(DEPOT, DAY, {
      collected: [
        row({ amountIdr: 10_000 }),
        row({ depotId: 'depot-lain', amountIdr: 999_000 }),
        row({ depotId: 'depot-lain', method: 'QRIS', amountIdr: 888_000 }),
      ],
      claims: [],
      kasbon: [],
    });
    expect(day.cashIn?.totalIdr).toBe(10_000);
    expect(day.nonCash?.totalIdr).toBe(0);
  });

  it('lists what went out in the order it was approved, kasbon and claims together', () => {
    const day = composeCashDay(DEPOT, DAY, {
      collected: [],
      claims: [
        claim({ id: 'c-late', reviewedAt: '2026-12-30T09:00:00.000Z', category: 'PARKING_TOLL', description: 'Parkir' }),
        claim({ id: 'c-early', reviewedAt: '2026-12-29T17:00:00.000Z', category: 'VEHICLE_REPAIR', description: 'Ganti oli' }),
      ],
      kasbon: [
        kasbon({ id: 'k-mid', decidedAt: '2026-12-30T04:00:00.000Z' }),
        kasbon({ id: 'k-anon', decidedAt: '2026-12-30T05:00:00.000Z', employeeName: null, amountIdr: 1_000 }),
      ],
    });
    expect(day.out?.items).toEqual([
      { kind: 'OTHER', id: 'c-early', label: 'Ganti oli', amountIdr: 30_000, at: '2026-12-29T17:00:00.000Z' },
      { kind: 'KASBON', id: 'k-mid', label: 'Budi', amountIdr: 50_000, at: '2026-12-30T04:00:00.000Z' },
      { kind: 'KASBON', id: 'k-anon', label: 'Kasbon', amountIdr: 1_000, at: '2026-12-30T05:00:00.000Z' },
      { kind: 'OTHER', id: 'c-late', label: 'Parkir', amountIdr: 30_000, at: '2026-12-30T09:00:00.000Z' },
    ]);
    expect(day.out).toMatchObject({ totalIdr: 111_000, fuelIdr: 0, kasbonIdr: 51_000, otherIdr: 60_000 });
    // More went out than came in: the depot is owed, and the figure says so rather than hiding at 0.
    expect(day.cashToDepositIdr).toBe(-111_000);
    expect(day.netIdr).toBe(-111_000);
  });

  it('a quiet day is zeros, not unknowns', () => {
    expect(composeCashDay(DEPOT, DAY, { collected: [], claims: [], kasbon: [] })).toEqual({
      depotId: DEPOT,
      date: DAY,
      cashIn: { totalIdr: 0, counterIdr: 0, deliveryIdr: 0, count: 0 },
      nonCash: { totalIdr: 0, qrisIdr: 0, transferIdr: 0, otherIdr: 0, count: 0 },
      out: { totalIdr: 0, fuelIdr: 0, kasbonIdr: 0, otherIdr: 0, items: [] },
      netIdr: 0,
      cashToDepositIdr: 0,
    });
  });

  describe('a source that could not be read', () => {
    const collected = [row({ amountIdr: 100_000 })];

    it('payments: money in and both totals are unknown, what went out is still shown', () => {
      const day = composeCashDay(DEPOT, DAY, { collected: null, claims: [claim({})], kasbon: [] });
      expect(day.cashIn).toBeNull();
      expect(day.nonCash).toBeNull();
      expect(day.out?.totalIdr).toBe(30_000);
      expect(day.netIdr).toBeNull();
      expect(day.cashToDepositIdr).toBeNull();
    });

    it('claims: what went out and both totals are unknown, money in is still shown', () => {
      const day = composeCashDay(DEPOT, DAY, { collected, claims: null, kasbon: [kasbon({})] });
      expect(day.cashIn?.totalIdr).toBe(100_000);
      expect(day.nonCash?.totalIdr).toBe(0);
      expect(day.out).toBeNull();
      expect(day.netIdr).toBeNull();
      expect(day.cashToDepositIdr).toBeNull();
    });

    it('kasbon: the same, because a missing kasbon is cash that left the till uncounted', () => {
      const day = composeCashDay(DEPOT, DAY, { collected, claims: [claim({})], kasbon: null });
      expect(day.cashIn?.totalIdr).toBe(100_000);
      expect(day.out).toBeNull();
      expect(day.netIdr).toBeNull();
      expect(day.cashToDepositIdr).toBeNull();
    });
  });
});
