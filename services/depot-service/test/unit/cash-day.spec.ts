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

  /*
   * Owner decision 2026-12-30 (closing report): courier ongkir is paid in cash every night, so it
   * leaves the till like an approved claim does. It is counted only when the caller asks for it:
   * a caller that does not gets the day exactly as it was before.
   */
  describe('courier ongkir', () => {
    const base = {
      collected: [row({ amountIdr: 475_000, count: 26 })],
      claims: [claim({ id: 'c-1', category: 'FUEL', amountIdr: 12_000 })],
      kasbon: [],
    };
    const fee = { courierId: 'k-2', name: 'Kurir Dua', notas: 3, gallons: 12, amountIdr: 12_000 };

    it('is cash out: its own total, one item per courier, and both formulas subtract it', () => {
      const day = composeCashDay(DEPOT, DAY, {
        ...base,
        courierFees: [fee, { courierId: 'k-1', name: null, notas: 5, gallons: 20, amountIdr: 20_000 }],
      });
      expect(day.out).toMatchObject({ totalIdr: 44_000, fuelIdr: 12_000, kasbonIdr: 0, otherIdr: 0, ongkirIdr: 32_000 });
      // Approvals in the order they were made, then the couriers, biggest first.
      expect(day.out?.items).toEqual([
        { kind: 'FUEL', id: 'c-1', label: 'Bensin', amountIdr: 12_000, at: '2026-12-30T02:00:00.000Z' },
        { kind: 'ONGKIR', id: 'k-1', label: 'Kurir', amountIdr: 20_000, at: null },
        { kind: 'ONGKIR', id: 'k-2', label: 'Kurir Dua', amountIdr: 12_000, at: null },
      ]);
      expect(day.netIdr).toBe(475_000 - 44_000);
      expect(day.cashToDepositIdr).toBe(431_000);
    });

    it('lists two couriers owed the same amount in a fixed order', () => {
      const day = composeCashDay(DEPOT, DAY, {
        ...base,
        courierFees: [
          { ...fee, courierId: 'k-9' },
          { ...fee, courierId: 'k-3' },
        ],
      });
      expect(day.out?.items.filter((i) => i.kind === 'ONGKIR').map((i) => i.id)).toEqual(['k-3', 'k-9']);
    });

    it('asked for and none paid: a zero, not an absent figure', () => {
      const day = composeCashDay(DEPOT, DAY, { ...base, courierFees: [] });
      expect(day.out).toMatchObject({ totalIdr: 12_000, ongkirIdr: 0 });
      expect(day.cashToDepositIdr).toBe(463_000);
    });

    it('a courier with nothing to be paid is not listed', () => {
      const day = composeCashDay(DEPOT, DAY, { ...base, courierFees: [{ ...fee, amountIdr: 0 }] });
      expect(day.out?.items.map((i) => i.kind)).toEqual(['FUEL']);
      expect(day.out?.ongkirIdr).toBe(0);
    });

    it('asked for and unreadable: what went out and both totals are unknown', () => {
      const day = composeCashDay(DEPOT, DAY, { ...base, courierFees: null });
      expect(day.cashIn?.totalIdr).toBe(475_000);
      expect(day.out).toBeNull();
      expect(day.netIdr).toBeNull();
      expect(day.cashToDepositIdr).toBeNull();
    });

    it('not asked for: the day is the one the cash book has always answered', () => {
      const day = composeCashDay(DEPOT, DAY, base);
      expect(day.out).toEqual({
        totalIdr: 12_000,
        fuelIdr: 12_000,
        kasbonIdr: 0,
        otherIdr: 0,
        items: [{ kind: 'FUEL', id: 'c-1', label: 'Bensin', amountIdr: 12_000, at: '2026-12-30T02:00:00.000Z' }],
      });
      expect(day.cashToDepositIdr).toBe(463_000);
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
