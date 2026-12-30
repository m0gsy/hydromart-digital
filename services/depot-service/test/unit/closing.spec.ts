import {
  ClosingInputs,
  ClosingSources,
  SalesMeter,
  SalesNota,
  composeClosing,
  courierFees,
} from '../../src/domain/closing';

/*
 * The nightly closing report (spec docs/superpowers/specs/2026-12-30-closing-report-design.md).
 *
 * The fixture is depot Jatiwaringin's 27 Dec 2026 as production held it: 26 live notas, times and
 * amounts only. The hand-typed WhatsApp report of that night is what the first test expects, line
 * for line, so a rule that drifts from how a depot reads its own day fails here.
 */
const DEPOT = 'depot-1';
const DAY = '2026-12-27';
const KURIR = 'kurir-1';
const KASIR = 'kasir-1';

type Flag = 'K' | 'D' | 'A'; // K = counter, taken away; D = counter, delivered; A = app order, delivered
type Line = [quantity: number, unitPrice: number];
type Row = [time: string, flag: Flag, agen: boolean, fee: number, discount: number, total: number, lines: Line[]];

const DAY_27: Row[] = [
  ['07:24', 'D', false, 4000, 0, 36000, [[4, 8000]]],
  ['08:04', 'K', false, 0, 0, 8000, [[1, 8000]]],
  ['08:24', 'K', false, 0, 0, 8000, [[1, 8000]]],
  ['09:07', 'K', false, 0, 0, 8000, [[1, 8000]]],
  ['09:07', 'D', false, 1000, 0, 9000, [[1, 8000]]],
  ['10:14', 'K', false, 0, 0, 16000, [[2, 8000]]],
  ['10:14', 'D', false, 1000, 0, 9000, [[1, 8000]]],
  ['10:44', 'D', false, 1000, 0, 9000, [[1, 8000]]],
  ['11:18', 'K', false, 0, 0, 8000, [[1, 8000]]],
  ['12:59', 'D', true, 15000, 30000, 105000, [[15, 8000]]],
  ['13:37', 'D', true, 5000, 10000, 35000, [[5, 8000]]],
  ['13:38', 'K', false, 0, 0, 7000, [[1, 7000]]],
  ['13:43', 'K', false, 0, 0, 8000, [[1, 8000], [1, 0]]],
  ['14:55', 'K', false, 0, 0, 8000, [[1, 8000], [1, 0]]],
  ['15:16', 'K', false, 0, 0, 8000, [[1, 8000], [1, 0]]],
  ['16:47', 'K', false, 0, 0, 8000, [[1, 8000], [1, 0]]],
  ['17:50', 'K', false, 0, 0, 8000, [[1, 8000], [1, 0]]],
  ['17:50', 'K', false, 0, 0, 32000, [[4, 8000]]],
  ['17:51', 'K', false, 0, 0, 14000, [[2, 7000]]],
  ['17:52', 'K', true, 0, 10000, 30000, [[5, 8000]]],
  ['17:53', 'K', false, 0, 0, 8000, [[1, 8000]]],
  ['18:03', 'K', false, 0, 0, 40000, [[5, 8000]]],
  ['18:38', 'D', false, 3000, 0, 27000, [[3, 8000]]],
  ['18:52', 'A', false, 2000, 8000, 10000, [[2, 8000]]],
  ['19:30', 'K', false, 0, 0, 8000, [[1, 8000], [1, 0]]],
  ['20:08', 'K', false, 0, 0, 8000, [[1, 8000], [1, 0]]],
];

const GALON = 'Air Galon 19L (Isi Ulang)';

function nota(over: Partial<SalesNota> & { id: string }): SalesNota {
  return {
    orderNumber: `HM-${over.id}`,
    createdAt: '2026-12-27T01:00:00.000Z',
    status: 'COMPLETED',
    countsAsSale: true,
    voidReason: null,
    isWalkIn: true,
    isPickup: true,
    customerId: `cust-${over.id}`,
    recipientName: 'Pembeli',
    cashierId: KASIR,
    cashierName: 'Kasir Satu',
    driverId: null,
    driverName: null,
    subtotalIdr: 8000,
    deliveryFeeIdr: 0,
    discountIdr: 0,
    totalIdr: 8000,
    items: [{ productName: GALON, unitPriceIdr: 8000, quantity: 1, lineTotalIdr: 8000, isGallon: true }],
    ...over,
  };
}

/** WIB "HH:MM" on the fixture day as the UTC instant the order row holds. */
const at = (time: string): string => {
  const [h, m] = time.split(':').map(Number);
  return new Date(Date.UTC(2026, 11, 27, h - 7, m)).toISOString();
};

function fromRow([time, flag, , fee, discount, total, lines]: Row, i: number): SalesNota {
  const id = `n${String(i + 1).padStart(2, '0')}`;
  const delivered = flag !== 'K';
  return nota({
    id,
    createdAt: at(time),
    isWalkIn: flag !== 'A',
    isPickup: flag === 'K',
    cashierId: flag === 'A' ? null : KASIR,
    cashierName: flag === 'A' ? null : 'Kasir Satu',
    driverId: delivered ? KURIR : null,
    driverName: delivered ? 'Kurir Satu' : null,
    subtotalIdr: lines.reduce((s, [q, p]) => s + q * p, 0),
    deliveryFeeIdr: fee,
    discountIdr: discount,
    totalIdr: total,
    items: lines.map(([quantity, unitPriceIdr]) => ({
      productName: GALON,
      unitPriceIdr,
      quantity,
      lineTotalIdr: quantity * unitPriceIdr,
      isGallon: true,
    })),
  });
}

const meter = (over: Partial<SalesMeter> = {}): SalesMeter => ({
  reading: {
    openingM3: 1354.733,
    closingM3: 1356.092,
    openedAt: '2026-12-27T00:05:00.000Z',
    closedAt: '2026-12-27T14:00:00.000Z',
    openingTankPct: null,
    closingTankPct: 60,
  },
  meterLiters: 1359,
  varianceLiters: 29,
  varianceGallons: 1.5,
  varianceIdr: 9700,
  referenceVolumeMl: 19000,
  overTolerance: false,
  gallonsSold: 70,
  tank: { levelPct: 60 },
  openedByName: 'Petugas Pagi',
  closedByName: 'Petugas Malam',
  ...over,
});

const live = DAY_27.map(fromRow);
const agenIds = DAY_27.flatMap((r, i) => (r[2] ? [live[i].customerId] : []));
const cancelled = [
  nota({ id: 'x1', status: 'CANCELLED', countsAsSale: false, isWalkIn: false, isPickup: false, cashierId: null, cashierName: null, driverId: KURIR, driverName: 'Kurir Satu', deliveryFeeIdr: 1000, totalIdr: 9000 }),
  nota({ id: 'x2', status: 'CANCELLED', countsAsSale: false, isWalkIn: false, isPickup: false, cashierId: null, cashierName: null, deliveryFeeIdr: 1000, totalIdr: 9000 }),
  nota({ id: 'x3', status: 'VOIDED', countsAsSale: false, voidReason: 'Salah input', deliveryFeeIdr: 1000, totalIdr: 9000 }),
];

function sources(over: Partial<ClosingSources> = {}): ClosingSources {
  return {
    depotName: 'Depot Hydromart Jatiwaringin',
    sales: { notas: [...live, ...cancelled], meter: meter() },
    // Every nota of the day was rung as cash: the counter ones at the till, the app one to the courier.
    money: live.map((n, i) => ({
      orderId: n.id,
      channel: DAY_27[i][1] === 'A' ? ('delivery' as const) : ('counter' as const),
      method: 'CASH',
      amountIdr: n.totalIdr,
      count: 1,
      paidAt: n.createdAt,
    })),
    refunds: [{ orderId: 'x3', refundedIdr: 9000 }],
    claims: [
      {
        id: 'c-1',
        category: 'FUEL',
        amountIdr: 12000,
        description: 'Bensin',
        reviewedAt: at('11:51'),
        courierId: KURIR,
        reviewedBy: 'mgr-1',
      },
    ],
    kasbon: [],
    pendingClaims: { items: [], truncated: false },
    pendingKasbon: { items: [], truncated: false },
    agenIds,
    courierDeposits: [{ driverId: KURIR, expectedIdr: 10000, depositedIdr: 10000, shortfallIdr: 0, settlements: 1 }],
    gallons: { returned: 70, damaged: 0, issued: 70 },
    names: { [KURIR]: 'Kurir Satu', 'mgr-1': 'Manajer Satu' },
    openingStock: {},
    ...over,
  };
}

const inputs = (over: Partial<ClosingInputs> = {}): ClosingInputs => ({
  depositedCashIdr: 322000,
  stock: [{ item: 'GALON_KOSONG', counted: 23, received: 0 }],
  note: 'PB 9.000 dan kasbon 100.000 belum diajukan di aplikasi',
  ...over,
});

const compose = (s: Partial<ClosingSources> = {}, i: Partial<ClosingInputs> | null = {}) =>
  composeClosing(DEPOT, DAY, sources(s), i === null ? null : inputs(i));

describe('composeClosing: 27 Dec as the depot typed it', () => {
  const report = compose();

  it('splits the gallons the way the hand-typed report did, and adds up to the same income', () => {
    expect(report.sales).toEqual({
      lines: [
        { kind: 'KASIR', productName: GALON, unitPriceIdr: 8000, quantity: 23, amountIdr: 184000, isGallon: true },
        { kind: 'KASIR', productName: GALON, unitPriceIdr: 7000, quantity: 3, amountIdr: 21000, isGallon: true },
        { kind: 'ANTARAN', productName: GALON, unitPriceIdr: 8000, quantity: 11, amountIdr: 88000, isGallon: true },
      ],
      reseller: { notas: 3, gallons: 25, otherUnits: 0, amountIdr: 150000, avgGallonPriceIdr: 6000 },
      free: { units: 8, gallons: 8 },
      otherDiscountIdr: 0,
      ongkir: { notas: 8, gallons: 32, amountIdr: 32000 },
      adjustmentIdr: 0,
      gallons: 70,
      revenueIdr: 475000,
    });
  });

  it('counts ongkir as cash out, so the depot hands in 431.000 against the 322.000 it did', () => {
    expect(report.moneyIn).toMatchObject({
      cashCounterIdr: 465000,
      cashDeliveryIdr: 10000,
      cashIdr: 475000,
      qrisIdr: 0,
      transferIdr: 0,
      otherIdr: 0,
      nonCashIdr: 0,
      nonCashRows: [],
    });
    expect(report.moneyOut).toEqual({
      totalIdr: 44000,
      fuelIdr: 12000,
      kasbonIdr: 0,
      otherIdr: 0,
      ongkirIdr: 32000,
      items: [
        { kind: 'FUEL', id: 'c-1', label: 'Bensin', amountIdr: 12000, at: at('11:51'), requestedBy: 'Kurir Satu', approvedBy: 'Manajer Satu', notas: null, gallons: null },
        { kind: 'ONGKIR', id: KURIR, label: 'Kurir Satu', amountIdr: 32000, at: null, requestedBy: null, approvedBy: null, notas: 8, gallons: 32 },
      ],
    });
    expect(report.deposit).toEqual({
      cashInIdr: 475000,
      outIdr: 44000,
      expectedIdr: 431000,
      depositedIdr: 322000,
      differenceIdr: -109000,
    });
  });

  it('heads the sheet with the same figures', () => {
    expect(report).toMatchObject({ version: 1, depotId: DEPOT, depotName: 'Depot Hydromart Jatiwaringin', date: DAY });
    expect(report.summary).toEqual({
      gallonsSold: 70,
      revenueIdr: 475000,
      cashToDepositIdr: 431000,
      depositedCashIdr: 322000,
      cashDifferenceIdr: -109000,
      meterVarianceGallons: 1.5,
    });
    expect(report.note).toBe('PB 9.000 dan kasbon 100.000 belum diajukan di aplikasi');
  });

  it('reads the meter off the reconciliation, in gallons as well as litres', () => {
    expect(report.meter).toEqual({
      openingM3: 1354.733,
      closingM3: 1356.092,
      openedAt: '2026-12-27T00:05:00.000Z',
      closedAt: '2026-12-27T14:00:00.000Z',
      openedByName: 'Petugas Pagi',
      closedByName: 'Petugas Malam',
      meterLiters: 1359,
      meterGallons: 71.5,
      gallonsSold: 70,
      varianceGallons: 1.5,
      varianceIdr: 9700,
      overTolerance: false,
      tankPct: 60,
    });
  });

  it('lists every nota, oldest first, with its kind, its free gallons and how it was paid', () => {
    expect(report.notas).toHaveLength(29);
    expect(report.notas?.[0]).toEqual({
      id: 'n01',
      orderNumber: 'HM-n01',
      at: at('07:24'),
      status: 'COMPLETED',
      countsAsSale: true,
      voidReason: null,
      kind: 'ANTARAN',
      buyer: 'Pembeli',
      gallons: 4,
      freeGallons: 0,
      totalIdr: 36000,
      methods: ['CASH'],
      cashierName: 'Kasir Satu',
      courierName: 'Kurir Satu',
    });
    const byId = (id: string) => report.notas?.find((n) => n.id === id);
    expect(byId('n10')).toMatchObject({ kind: 'RESELLER', gallons: 15, freeGallons: 0, totalIdr: 105000 });
    expect(byId('n13')).toMatchObject({ kind: 'KASIR', gallons: 2, freeGallons: 1, totalIdr: 8000 });
    // The app order: two gallons, one of them paid by the Rp8.000 voucher.
    expect(byId('n24')).toMatchObject({ kind: 'ANTARAN', gallons: 2, freeGallons: 1, totalIdr: 10000, cashierName: null });
    expect(byId('x3')).toMatchObject({ countsAsSale: false, kind: null, voidReason: 'Salah input', methods: [] });
    expect(report.notas?.map((n) => n.at)).toEqual([...(report.notas ?? [])].map((n) => n.at).sort());
  });

  it('gives the till and the courier each their own row', () => {
    expect(report.cashiers).toEqual([
      { cashierId: KASIR, name: 'Kasir Satu', notas: 25, gallons: 68, revenueIdr: 465000, cashIdr: 465000, nonCashIdr: 0 },
    ]);
    expect(report.couriers).toEqual([
      {
        courierId: KURIR,
        name: 'Kurir Satu',
        delivered: 8,
        failed: 1,
        gallons: 32,
        ongkirIdr: 32000,
        cashCollectedIdr: 10000,
        expectedIdr: 10000,
        depositedIdr: 10000,
        shortfallIdr: 0,
        settlements: 1,
      },
    ]);
  });

  it('starts stock from the first night: the count is the baseline, nothing to compare yet', () => {
    expect(report.gallons).toEqual({ returned: 70, damaged: 0, issued: 70 });
    expect(report.stock).toEqual([
      { item: 'GALON_KOSONG', openingQty: null, openingDate: null, receivedQty: 0, usedQty: 0, expectedQty: null, countedQty: 23, differenceQty: null },
      { item: 'TUTUP', openingQty: null, openingDate: null, receivedQty: null, usedQty: 70, expectedQty: null, countedQty: null, differenceQty: null },
      { item: 'SEGEL', openingQty: null, openingDate: null, receivedQty: null, usedQty: 70, expectedQty: null, countedQty: null, differenceQty: null },
      { item: 'TISU', openingQty: null, openingDate: null, receivedQty: null, usedQty: null, expectedQty: null, countedQty: null, differenceQty: null },
    ]);
  });

  it('says what needs a second look', () => {
    expect(report.attention).toEqual([
      { code: 'NOTAS_CANCELLED', count: 2 },
      { code: 'NOTAS_VOIDED', count: 1 },
      { code: 'REFUNDS', count: 1, amountIdr: 9000 },
      { code: 'CASH_DIFFERENCE', amountIdr: -109000 },
      { code: 'STOCK_NOT_COUNTED', detail: 'TUTUP, SEGEL, TISU' },
      { code: 'NO_NONCASH_PAYMENTS' },
    ]);
  });
});

describe('composeClosing: which kind a nota is', () => {
  const kindOf = (over: Partial<SalesNota>, agen = false) => {
    const n = nota({ id: 'k1', ...over });
    return compose({ sales: { notas: [n], meter: meter() }, agenIds: agen ? [n.customerId] : [], money: [] }).notas?.[0].kind;
  };

  it('a counter sale the buyer takes away is Kasir, though production also flags it as a pick-up', () => {
    expect(kindOf({ isWalkIn: true, isPickup: true })).toBe('KASIR');
    expect(kindOf({ isWalkIn: true, isPickup: false })).toBe('KASIR');
  });

  it('a delivery fee, or an order that is neither rung at the counter nor picked up, is Antaran', () => {
    expect(kindOf({ isWalkIn: true, isPickup: false, deliveryFeeIdr: 1000, totalIdr: 9000 })).toBe('ANTARAN');
    expect(kindOf({ isWalkIn: false, isPickup: false })).toBe('ANTARAN');
    expect(kindOf({ isWalkIn: true, isPickup: true, deliveryFeeIdr: 1000, totalIdr: 9000 })).toBe('ANTARAN');
  });

  it('an app or WhatsApp order collected at the depot is Ambil sendiri', () => {
    expect(kindOf({ isWalkIn: false, isPickup: true })).toBe('AMBIL');
  });

  it('an agen is Reseller whatever else the nota is', () => {
    expect(kindOf({ isWalkIn: true, isPickup: true }, true)).toBe('RESELLER');
    expect(kindOf({ isWalkIn: false, isPickup: false, deliveryFeeIdr: 1000, totalIdr: 9000 }, true)).toBe('RESELLER');
  });
});

describe('composeClosing: free and discounted gallons', () => {
  const salesOf = (n: SalesNota) => compose({ sales: { notas: [n], meter: meter() }, agenIds: [], money: [] }).sales;
  const line = (quantity: number, unitPriceIdr: number, productName = GALON) => ({
    productName,
    unitPriceIdr,
    quantity,
    lineTotalIdr: quantity * unitPriceIdr,
    isGallon: true,
  });

  it('a discount smaller than one gallon pays for none: it is "potongan lain"', () => {
    const s = salesOf(nota({ id: 'v1', items: [line(3, 8000)], subtotalIdr: 24000, discountIdr: 5000, totalIdr: 19000 }));
    expect(s).toMatchObject({
      lines: [{ kind: 'KASIR', quantity: 3, amountIdr: 24000 }],
      free: { units: 0, gallons: 0 },
      otherDiscountIdr: 5000,
      adjustmentIdr: 0,
      revenueIdr: 19000,
    });
  });

  it('a discount pays for whole gallons and leaves the rest as "potongan lain"', () => {
    const s = salesOf(nota({ id: 'v2', items: [line(3, 8000)], subtotalIdr: 24000, discountIdr: 20000, totalIdr: 4000 }));
    expect(s).toMatchObject({
      lines: [{ kind: 'KASIR', quantity: 1, amountIdr: 8000 }],
      free: { units: 2, gallons: 2 },
      otherDiscountIdr: 4000,
      adjustmentIdr: 0,
      revenueIdr: 4000,
    });
  });

  it('never frees more gallons than the nota paid for', () => {
    const s = salesOf(nota({ id: 'v3', items: [line(1, 8000)], subtotalIdr: 8000, discountIdr: 8000, totalIdr: 0 }));
    expect(s).toMatchObject({ lines: [], free: { units: 1, gallons: 1 }, otherDiscountIdr: 0, adjustmentIdr: 0, revenueIdr: 0 });
  });

  it('takes the dearest gallons first when a nota mixes prices', () => {
    const s = salesOf(
      nota({ id: 'v4', items: [line(1, 7000), line(2, 8000)], subtotalIdr: 23000, discountIdr: 17000, totalIdr: 6000 }),
    );
    // 17.000 pays for both 8.000 gallons (16.000); the 1.000 left does not reach a 7.000 one.
    expect(s).toMatchObject({
      lines: [{ kind: 'KASIR', unitPriceIdr: 7000, quantity: 1, amountIdr: 7000 }],
      free: { units: 2, gallons: 2 },
      otherDiscountIdr: 1000,
      adjustmentIdr: 0,
    });
  });

  it('keeps products and prices apart, and counts a free unit that is not a gallon as a unit only', () => {
    const s = salesOf(
      nota({
        id: 'v5',
        items: [
          line(2, 8000),
          line(1, 15000, 'Galon Baru + Air 19L'),
          { productName: 'Tisu', unitPriceIdr: 0, quantity: 1, lineTotalIdr: 0, isGallon: false },
        ],
        subtotalIdr: 31000,
        totalIdr: 31000,
      }),
    );
    expect(s?.lines).toEqual([
      { kind: 'KASIR', productName: GALON, unitPriceIdr: 8000, quantity: 2, amountIdr: 16000, isGallon: true },
      { kind: 'KASIR', productName: 'Galon Baru + Air 19L', unitPriceIdr: 15000, quantity: 1, amountIdr: 15000, isGallon: true },
    ]);
    expect(s?.free).toEqual({ units: 1, gallons: 0 });
    expect(s?.gallons).toBe(3);
  });

  it('a reseller keeps its gallons at what was left after its discount, with no average when other goods ride along', () => {
    const n = nota({
      id: 'v6',
      items: [line(10, 8000), { productName: 'Tutup', unitPriceIdr: 500, quantity: 4, lineTotalIdr: 2000, isGallon: false }],
      subtotalIdr: 82000,
      discountIdr: 20000,
      totalIdr: 62000,
    });
    const s = compose({ sales: { notas: [n], meter: meter() }, agenIds: [n.customerId], money: [] }).sales;
    expect(s).toMatchObject({
      lines: [],
      reseller: { notas: 1, gallons: 10, otherUnits: 4, amountIdr: 62000, avgGallonPriceIdr: null },
      free: { units: 0, gallons: 0 },
      otherDiscountIdr: 0,
      adjustmentIdr: 0,
      revenueIdr: 62000,
    });
  });

  it('carries a nota whose lines do not add up to its total as its own line, and says so', () => {
    const report = compose({
      sales: { notas: [nota({ id: 'v7', items: [line(1, 8000)], subtotalIdr: 8000, totalIdr: 8500 })], meter: meter() },
      agenIds: [],
      money: [],
    });
    expect(report.sales).toMatchObject({ adjustmentIdr: 500, revenueIdr: 8500 });
    expect(report.attention).toContainEqual({ code: 'SALES_DO_NOT_ADD_UP', amountIdr: 500 });
  });
});

describe('composeClosing: cash to hand in', () => {
  it('does not pay out a delivery fee on a nota with no courier, and lists it', () => {
    const feeNoCourier = nota({ id: 'f1', isPickup: false, deliveryFeeIdr: 3000, totalIdr: 11000 });
    const report = compose({
      sales: { notas: [feeNoCourier], meter: meter() },
      agenIds: [],
      money: [{ orderId: 'f1', channel: 'counter', method: 'CASH', amountIdr: 11000, count: 1, paidAt: at('09:00') }],
      claims: [],
    });
    expect(report.moneyOut).toMatchObject({ totalIdr: 0, ongkirIdr: 0, items: [] });
    expect(report.deposit.expectedIdr).toBe(11000);
    expect(report.attention).toContainEqual({ code: 'FEE_WITHOUT_COURIER', count: 1, amountIdr: 3000 });
  });

  it('names the courier on the ongkir row the way "Per kurir" does, whichever nota carried the name', () => {
    const fee = (id: string, driverId: string, driverName: string | null) =>
      nota({ id, isWalkIn: false, isPickup: false, driverId, driverName, deliveryFeeIdr: 2000, subtotalIdr: 8000, totalIdr: 10000 });
    const notas = [fee('u1', 'kurir-a', null), fee('u2', 'kurir-a', 'Kurir A'), fee('u3', 'kurir-b', null), fee('u4', 'kurir-c', null)];
    // one name arrives on a later nota, one only from the account lookup, one from nowhere
    expect(courierFees(notas).map((f) => [f.courierId, f.name])).toEqual([
      ['kurir-a', 'Kurir A'],
      ['kurir-b', null],
      ['kurir-c', null],
    ]);
    const report = compose({ sales: { notas, meter: meter() }, agenIds: [], money: [], claims: [], kasbon: [], courierDeposits: [], names: { 'kurir-b': 'Kurir B' } });
    const labels = (rows: { label?: string; name?: string }[] | undefined) => rows?.map((r) => r.label ?? r.name).sort();
    expect(labels(report.moneyOut?.items)).toEqual(['Kurir', 'Kurir A', 'Kurir B']);
    expect(labels(report.couriers ?? undefined)).toEqual(['Kurir', 'Kurir A', 'Kurir B']);
  });

  // The sale and its ongkir are counted the moment the nota exists. Whoever reads the sheet while
  // one is still being prepared or on its way is told so; a finished day says nothing.
  it('names the sales still being prepared or on their way, and none once they are done', () => {
    const onTheWay = nota({ id: 'w1', status: 'ON_DELIVERY', isWalkIn: false, isPickup: false, driverId: KURIR, driverName: 'Kurir Satu', deliveryFeeIdr: 2000, subtotalIdr: 16000, totalIdr: 18000 });
    const waiting = nota({ id: 'w2', status: 'CONFIRMED', isWalkIn: false, isPickup: true, totalIdr: 8000 });
    const done = nota({ id: 'w3', status: 'DELIVERED', totalIdr: 8000 });
    const cancelled = nota({ id: 'w4', status: 'CANCELLED', countsAsSale: false, totalIdr: 8000 });
    const report = compose({ sales: { notas: [onTheWay, waiting, done, cancelled], meter: meter() }, agenIds: [], money: [] });
    expect(report.attention).toContainEqual({ code: 'NOTAS_NOT_FINISHED', count: 2, amountIdr: 26000 });
    // counted all the same: the ongkir of the one on its way is in tonight's cash out
    expect(report.moneyOut?.ongkirIdr).toBe(2000);
    expect(compose().attention.map((a) => a.code)).not.toContain('NOTAS_NOT_FINISHED');
  });

  it('pays the ongkir in cash whatever way the nota was paid, and lists each non-cash payment', () => {
    const n = nota({ id: 't1', isPickup: false, driverId: KURIR, driverName: 'Kurir Satu', deliveryFeeIdr: 2000, totalIdr: 18000, subtotalIdr: 16000, items: [{ productName: GALON, unitPriceIdr: 8000, quantity: 2, lineTotalIdr: 16000, isGallon: true }] });
    const report = compose({
      sales: { notas: [n], meter: meter() },
      agenIds: [],
      money: [{ orderId: 't1', channel: 'counter', method: 'TRANSFER', amountIdr: 18000, count: 1, paidAt: at('10:00') }],
      claims: [],
    }, { depositedCashIdr: 0, note: 'Ongkir dibayar dari kas kecil' });
    expect(report.moneyIn).toMatchObject({
      cashIdr: 0,
      transferIdr: 18000,
      nonCashIdr: 18000,
      nonCashRows: [{ orderId: 't1', orderNumber: 'HM-t1', method: 'TRANSFER', amountIdr: 18000, paidAt: at('10:00') }],
    });
    // No cash came in and Rp2.000 went out: the till is owed, and the figure says so.
    expect(report.deposit).toEqual({ cashInIdr: 0, outIdr: 2000, expectedIdr: -2000, depositedIdr: 0, differenceIdr: 2000 });
    expect(report.notas?.[0].methods).toEqual(['TRANSFER']);
    expect(report.attention.map((a) => a.code)).not.toContain('NO_NONCASH_PAYMENTS');
  });

  it('names a payment of an earlier day by its order id only: its nota is not on this sheet', () => {
    const report = compose({
      money: [{ orderId: 'kemarin', channel: 'delivery', method: 'QRIS', amountIdr: 16000, count: 1, paidAt: at('08:00') }],
    });
    expect(report.moneyIn?.nonCashRows).toEqual([
      { orderId: 'kemarin', orderNumber: null, method: 'QRIS', amountIdr: 16000, paidAt: at('08:00') },
    ]);
  });

  it('adds approved kasbon and other claims, each with who asked and who approved', () => {
    const report = compose({
      claims: [
        ...(sources().claims ?? []),
        { id: 'c-2', category: 'OTHER', amountIdr: 9000, description: 'Plastik', reviewedAt: at('15:00'), courierId: 'staf-9', reviewedBy: null },
      ],
      kasbon: [{ id: 'k-1', employeeName: 'Karyawan', amountIdr: 100000, decidedAt: at('16:00'), decidedBy: 'mgr-1' }],
    });
    expect(report.moneyOut).toMatchObject({ totalIdr: 153000, fuelIdr: 12000, kasbonIdr: 100000, otherIdr: 9000, ongkirIdr: 32000 });
    expect(report.moneyOut?.items.slice(1, 3)).toEqual([
      { kind: 'OTHER', id: 'c-2', label: 'Plastik', amountIdr: 9000, at: at('15:00'), requestedBy: null, approvedBy: null, notas: null, gallons: null },
      { kind: 'KASBON', id: 'k-1', label: 'Karyawan', amountIdr: 100000, at: at('16:00'), requestedBy: 'Karyawan', approvedBy: 'Manajer Satu', notas: null, gallons: null },
    ]);
    // Had the "PB" and the kasbon of that night been entered in the app, the 322.000 the depot
    // handed in is exactly the cash this formula asks for.
    expect(report.deposit).toMatchObject({ expectedIdr: 322000, depositedIdr: 322000, differenceIdr: 0 });
    expect(report.attention.map((a) => a.code)).not.toContain('CASH_DIFFERENCE');
  });

  it('a close with no inputs (an app build from before the report) leaves the cash handed in empty and says so', () => {
    const report = compose({}, null);
    expect(report.deposit).toMatchObject({ expectedIdr: 431000, depositedIdr: null, differenceIdr: null });
    expect(report.summary).toMatchObject({ depositedCashIdr: null, cashDifferenceIdr: null });
    expect(report.note).toBeNull();
    expect(report.attention).toContainEqual({ code: 'DEPOSIT_NOT_ENTERED' });
    expect(report.attention).toContainEqual({ code: 'STOCK_NOT_COUNTED', detail: 'GALON_KOSONG, TUTUP, SEGEL, TISU' });
    expect(report.attention.map((a) => a.code)).not.toContain('CASH_DIFFERENCE');
  });
});

describe('composeClosing: more than one cashier, courier and non-cash payment', () => {
  const galon = (quantity: number) => [
    { productName: GALON, unitPriceIdr: 8000, quantity, lineTotalIdr: quantity * 8000, isGallon: true },
  ];
  const cash = (orderId: string, amountIdr: number, channel: 'counter' | 'delivery' = 'counter') => ({
    orderId,
    channel,
    method: 'CASH',
    amountIdr,
    count: 1,
    paidAt: at('09:00'),
  });

  it('lists each cashier, biggest takings first, a nameless one as "Kasir tanpa nama"', () => {
    const report = compose({
      sales: {
        notas: [
          nota({ id: 'a', cashierId: 'k-a', cashierName: 'Kasir A' }),
          nota({ id: 'b', cashierId: 'k-b', cashierName: null, items: galon(2), subtotalIdr: 16000, totalIdr: 16000 }),
          nota({ id: 'c', cashierId: 'k-c', cashierName: 'Kasir C' }),
        ],
        meter: meter(),
      },
      agenIds: [],
      // Kasir A's nota was paid in two parts; kasir C's by QRIS.
      money: [cash('a', 4000), cash('a', 4000), cash('b', 16000), { ...cash('c', 8000), method: 'QRIS' }],
    });
    expect(report.cashiers).toEqual([
      { cashierId: 'k-b', name: 'Kasir tanpa nama', notas: 1, gallons: 2, revenueIdr: 16000, cashIdr: 16000, nonCashIdr: 0 },
      { cashierId: 'k-a', name: 'Kasir A', notas: 1, gallons: 1, revenueIdr: 8000, cashIdr: 8000, nonCashIdr: 0 },
      { cashierId: 'k-c', name: 'Kasir C', notas: 1, gallons: 1, revenueIdr: 8000, cashIdr: 0, nonCashIdr: 8000 },
    ]);
  });

  it('lists each courier by name, and one who only handed in cash today still has a row', () => {
    const delivered = (id: string, driverId: string, driverName: string | null) =>
      nota({ id, isPickup: false, driverId, driverName, deliveryFeeIdr: 1000, totalIdr: 9000 });
    const report = compose({
      sales: {
        notas: [delivered('d1', 'kur-b', 'Kurir B'), delivered('d2', 'kur-b', 'Kurir B'), delivered('d3', 'kur-a', 'Kurir A')],
        meter: meter(),
      },
      agenIds: [],
      money: [cash('d1', 9000, 'delivery'), cash('d2', 9000, 'delivery'), cash('d3', 9000)],
      claims: [],
      courierDeposits: [
        { driverId: 'kur-b', expectedIdr: 18000, depositedIdr: 17000, shortfallIdr: 1000, settlements: 1 },
        { driverId: 'kur-x', expectedIdr: 5000, depositedIdr: 5000, shortfallIdr: 0, settlements: 1 },
        { driverId: 'kur-z', expectedIdr: 1000, depositedIdr: 1000, shortfallIdr: 0, settlements: 1 },
        { driverId: 'kur-y', expectedIdr: 2000, depositedIdr: 2000, shortfallIdr: 0, settlements: 1 },
      ],
      names: { 'kur-x': 'Kurir X' },
    });
    const zero = { delivered: 0, failed: 0, gallons: 0, ongkirIdr: 0, cashCollectedIdr: 0 };
    // By name; two with no readable name ("Kurir") come first, in a fixed order of their own.
    expect(report.couriers).toEqual([
      { courierId: 'kur-y', name: 'Kurir', ...zero, expectedIdr: 2000, depositedIdr: 2000, shortfallIdr: 0, settlements: 1 },
      { courierId: 'kur-z', name: 'Kurir', ...zero, expectedIdr: 1000, depositedIdr: 1000, shortfallIdr: 0, settlements: 1 },
      // Paid at the counter, so nothing collected at the door; nothing handed in today.
      { courierId: 'kur-a', name: 'Kurir A', delivered: 1, failed: 0, gallons: 1, ongkirIdr: 1000, cashCollectedIdr: 0, expectedIdr: 0, depositedIdr: 0, shortfallIdr: 0, settlements: 0 },
      { courierId: 'kur-b', name: 'Kurir B', delivered: 2, failed: 0, gallons: 2, ongkirIdr: 2000, cashCollectedIdr: 18000, expectedIdr: 18000, depositedIdr: 17000, shortfallIdr: 1000, settlements: 1 },
      { courierId: 'kur-x', name: 'Kurir X', ...zero, expectedIdr: 5000, depositedIdr: 5000, shortfallIdr: 0, settlements: 1 },
    ]);
    expect(report.moneyOut?.items.map((i) => [i.label, i.amountIdr, i.notas, i.gallons])).toEqual([
      ['Kurir B', 2000, 2, 2],
      ['Kurir A', 1000, 1, 1],
    ]);
  });

  it('lists the non-cash payments in the order the money came in', () => {
    const report = compose({
      money: [
        { orderId: 'n02', channel: 'counter', method: 'QRIS', amountIdr: 8000, count: 1, paidAt: at('10:00') },
        { orderId: 'n03', channel: 'counter', method: 'TRANSFER', amountIdr: 8000, count: 1, paidAt: at('09:00') },
      ],
    });
    expect(report.moneyIn?.nonCashRows.map((r) => [r.orderNumber, r.method])).toEqual([
      ['HM-n03', 'TRANSFER'],
      ['HM-n02', 'QRIS'],
    ]);
  });
});

describe('composeClosing: stock', () => {
  const stockOf = (over: Partial<ClosingSources>, stock: ClosingInputs['stock']) =>
    compose(over, { stock }).stock;
  // DAY is 27 Dec: a count made on the 26th is last night's.
  const counted = (date: string) => ({
    GALON_KOSONG: { qty: 23, date },
    TUTUP: { qty: 500, date },
    SEGEL: { qty: 400, date },
    TISU: { qty: 10, date },
  });
  const YESTERDAY = counted('2026-12-26');

  it('from the second night: opening + in - used = should be left, against the count', () => {
    const stock = stockOf(
      { openingStock: YESTERDAY, gallons: { returned: 66, damaged: 1, issued: 70 } },
      [
        { item: 'GALON_KOSONG', counted: 17, received: 0 },
        { item: 'TUTUP', counted: 925, received: 500 },
        { item: 'SEGEL', counted: 330, received: null },
        { item: 'TISU', counted: 8, received: 2 },
      ],
    );
    expect(stock).toEqual([
      // 70 went out, 65 came back good: 5 fewer empties than this morning.
      { item: 'GALON_KOSONG', openingQty: 23, openingDate: '2026-12-26', receivedQty: 0, usedQty: 5, expectedQty: 18, countedQty: 17, differenceQty: -1 },
      { item: 'TUTUP', openingQty: 500, openingDate: '2026-12-26', receivedQty: 500, usedQty: 70, expectedQty: 930, countedQty: 925, differenceQty: -5 },
      // Nothing typed for goods in reads as none received.
      { item: 'SEGEL', openingQty: 400, openingDate: '2026-12-26', receivedQty: 0, usedQty: 70, expectedQty: 330, countedQty: 330, differenceQty: 0 },
      // Tisu has no rule: what was used is what the counts imply.
      { item: 'TISU', openingQty: 10, openingDate: '2026-12-26', receivedQty: 2, usedQty: 4, expectedQty: null, countedQty: 8, differenceQty: null },
    ]);
  });

  it('flags a difference and an item nobody counted, and says nothing when all agree', () => {
    const opening = YESTERDAY;
    const off = compose({ openingStock: opening }, { stock: [{ item: 'TUTUP', counted: 425, received: 0 }] });
    expect(off.attention).toContainEqual({ code: 'STOCK_DIFFERENCE', detail: 'TUTUP', count: -5 });
    expect(off.attention).toContainEqual({ code: 'STOCK_NOT_COUNTED', detail: 'GALON_KOSONG, SEGEL, TISU' });
    const exact = compose(
      { openingStock: opening },
      {
        stock: [
          { item: 'GALON_KOSONG', counted: 23, received: 0 },
          { item: 'TUTUP', counted: 430, received: 0 },
          { item: 'SEGEL', counted: 330, received: 0 },
          { item: 'TISU', counted: 9, received: 0 },
        ],
      },
    );
    expect(exact.attention.map((a) => a.code)).toEqual(
      expect.not.arrayContaining(['STOCK_DIFFERENCE', 'STOCK_NOT_COUNTED', 'STOCK_OPENING_OLD']),
    );
  });

  // A day in between that nobody counted: what was used and what came in on it is unknown, so
  // 500 - 70 would be a figure about two days' use measured against one day's sales.
  it('expects nothing against a count older than last night, shows its day, and starts again from tonight', () => {
    const report = compose(
      { openingStock: { ...counted('2026-12-25'), SEGEL: { qty: 400, date: '2026-12-26' } } },
      {
        stock: [
          { item: 'GALON_KOSONG', counted: 20, received: 0 },
          { item: 'TUTUP', counted: 380, received: 0 },
          { item: 'SEGEL', counted: 330, received: 0 },
          { item: 'TISU', counted: 8, received: 2 },
        ],
      },
    );
    expect(report.stock).toEqual([
      { item: 'GALON_KOSONG', openingQty: 23, openingDate: '2026-12-25', receivedQty: 0, usedQty: 0, expectedQty: null, countedQty: 20, differenceQty: null },
      { item: 'TUTUP', openingQty: 500, openingDate: '2026-12-25', receivedQty: 0, usedQty: 70, expectedQty: null, countedQty: 380, differenceQty: null },
      // Counted last night: this one still adds up.
      { item: 'SEGEL', openingQty: 400, openingDate: '2026-12-26', receivedQty: 0, usedQty: 70, expectedQty: 330, countedQty: 330, differenceQty: 0 },
      // Tisu's use is implied by two counts, so it too needs them a night apart.
      { item: 'TISU', openingQty: 10, openingDate: '2026-12-25', receivedQty: 2, usedQty: null, expectedQty: null, countedQty: 8, differenceQty: null },
    ]);
    expect(report.attention).toContainEqual({ code: 'STOCK_OPENING_OLD', detail: 'GALON_KOSONG, TUTUP, TISU' });
    expect(report.attention.map((a) => a.code)).not.toContain('STOCK_DIFFERENCE');
  });

  it('counts the night before across a month and a year end', () => {
    const tutup = (day: string, counted: string) =>
      composeClosing(DEPOT, day, sources({ openingStock: { TUTUP: { qty: 500, date: counted } } }), inputs({})).stock[1];
    expect(tutup('2027-01-01', '2026-12-31').expectedQty).toBe(430);
    expect(tutup('2027-03-01', '2027-02-28').expectedQty).toBe(430);
    expect(tutup('2027-03-01', '2027-02-27').expectedQty).toBeNull();
  });
});

describe('composeClosing: the meter', () => {
  it('a depot that read no meter still closes: the section is empty and the sheet says so', () => {
    const report = compose({ sales: { notas: live, meter: meter({ reading: null, meterLiters: null, varianceGallons: null, varianceIdr: null, tank: { levelPct: null } }) } });
    expect(report.meter).toBeNull();
    expect(report.summary.meterVarianceGallons).toBeNull();
    expect(report.attention).toContainEqual({ code: 'METER_NOT_READ' });
  });

  it('a morning reading with no evening one is shown as it stands, and flagged', () => {
    const open = meter({
      reading: { openingM3: 1354.733, closingM3: null, openedAt: '2026-12-27T00:05:00.000Z', closedAt: null, openingTankPct: 80, closingTankPct: null },
      meterLiters: null,
      varianceLiters: null,
      varianceGallons: null,
      varianceIdr: null,
      closedByName: null,
      tank: { levelPct: 80 },
    });
    const report = compose({ sales: { notas: live, meter: open } });
    expect(report.meter).toMatchObject({ openingM3: 1354.733, closingM3: null, meterLiters: null, meterGallons: null, tankPct: 80 });
    expect(report.attention).toContainEqual({ code: 'METER_NOT_CLOSED' });
  });

  it('flags a difference above the depot tolerance, in gallons', () => {
    const report = compose({ sales: { notas: live, meter: meter({ overTolerance: true, varianceGallons: 6.5 }) } });
    expect(report.attention).toContainEqual({ code: 'METER_OVER_TOLERANCE', count: 6.5 });
    // Flagged with no figure rather than with a made-up one when the gallons were not worked out.
    const bare = compose({ sales: { notas: live, meter: meter({ overTolerance: true, varianceGallons: null }) } });
    expect(bare.attention).toContainEqual({ code: 'METER_OVER_TOLERANCE' });
  });
});

describe('composeClosing: what is still waiting', () => {
  it('lists open claims and kasbon with their sum, and says when the list was cut', () => {
    const report = compose({
      pendingClaims: {
        items: [
          { id: 'p1', category: 'OTHER', amountIdr: 9000, description: 'Plastik', courierId: KURIR, createdAt: at('12:00') },
          { id: 'p2', category: 'FUEL', amountIdr: 15000, description: 'Bensin', courierId: KURIR, createdAt: at('13:00') },
        ],
        truncated: true,
      },
      pendingKasbon: { items: [{ id: 'pk1', employeeName: 'Karyawan', amountIdr: 100000, createdAt: at('14:00') }], truncated: false },
    });
    expect(report.attention).toContainEqual({ code: 'PENDING_CLAIMS', count: 2, amountIdr: 24000, detail: 'more' });
    expect(report.attention).toContainEqual({ code: 'PENDING_KASBON', count: 1, amountIdr: 100000 });
  });
});

describe('composeClosing: a source that could not be read', () => {
  it('sales: everything built on notas is unknown, money in and approvals are still shown, cash to hand in is not', () => {
    const report = compose({ sales: null });
    expect(report.sales).toBeNull();
    expect(report.notas).toBeNull();
    expect(report.cashiers).toBeNull();
    expect(report.couriers).toBeNull();
    expect(report.meter).toBeNull();
    expect(report.moneyIn?.cashIdr).toBe(475000);
    // Ongkir comes from the notas: without them "Keluar" is cash that left the till uncounted.
    expect(report.moneyOut).toBeNull();
    expect(report.deposit).toEqual({ cashInIdr: 475000, outIdr: null, expectedIdr: null, depositedIdr: 322000, differenceIdr: null });
    expect(report.summary).toMatchObject({ gallonsSold: null, revenueIdr: null, cashToDepositIdr: null, cashDifferenceIdr: null });
    expect(report.stock.find((s) => s.item === 'TUTUP')).toMatchObject({ usedQty: null, expectedQty: null });
    expect(report.attention).toContainEqual({ code: 'SOURCE_UNREADABLE', detail: 'sales' });
    expect(report.attention.map((a) => a.code)).not.toContain('METER_NOT_READ');
  });

  it('payments: money in and the cash to hand in are unknown, each nota shows no method rather than "unpaid"', () => {
    const report = compose({ money: null });
    expect(report.moneyIn).toBeNull();
    expect(report.moneyOut?.totalIdr).toBe(44000);
    expect(report.deposit).toMatchObject({ cashInIdr: null, expectedIdr: null, differenceIdr: null });
    expect(report.notas?.[0].methods).toBeNull();
    expect(report.cashiers?.[0]).toMatchObject({ cashIdr: null, nonCashIdr: null });
    expect(report.couriers?.[0].cashCollectedIdr).toBeNull();
    expect(report.attention).toContainEqual({ code: 'SOURCE_UNREADABLE', detail: 'payments' });
    expect(report.attention.map((a) => a.code)).not.toContain('NO_NONCASH_PAYMENTS');
  });

  it('claims or kasbon: what went out and the cash to hand in are unknown', () => {
    for (const over of [{ claims: null }, { kasbon: null }] as Partial<ClosingSources>[]) {
      const report = compose(over);
      expect(report.moneyOut).toBeNull();
      expect(report.deposit.expectedIdr).toBeNull();
    }
    expect(compose({ claims: null, kasbon: null }).attention).toContainEqual({ code: 'SOURCE_UNREADABLE', detail: 'claims, kasbon' });
  });

  it('the agen list: the split by kind is unknown, the totals are not', () => {
    const report = compose({ agenIds: null });
    expect(report.sales).toBeNull();
    expect(report.notas?.[0].kind).toBeNull();
    expect(report.summary).toMatchObject({ gallonsSold: 70, revenueIdr: 475000, cashToDepositIdr: 431000 });
    expect(report.attention).toContainEqual({ code: 'SOURCE_UNREADABLE', detail: 'agen' });
  });

  it('the side reads: only their own figures go empty', () => {
    const report = compose({ refunds: null, pendingClaims: null, pendingKasbon: null, courierDeposits: null });
    expect(report.couriers?.[0]).toMatchObject({ ongkirIdr: 32000, expectedIdr: null, depositedIdr: null, shortfallIdr: null, settlements: null });
    expect(report.deposit.expectedIdr).toBe(431000);
    expect(report.attention).toContainEqual({ code: 'SOURCE_UNREADABLE', detail: 'refunds, pendingClaims, pendingKasbon, courierDeposits' });
    expect(report.attention.map((a) => a.code)).not.toContain('REFUNDS');
  });
});

describe('composeClosing: a quiet day', () => {
  it('is zeros, not unknowns, and asks for nothing but the count', () => {
    const report = compose(
      {
        sales: { notas: [], meter: meter({ reading: null, meterLiters: null, varianceLiters: null, varianceGallons: null, varianceIdr: null, gallonsSold: 0, tank: { levelPct: null } }) },
        money: [],
        refunds: [],
        claims: [],
        agenIds: [],
        courierDeposits: [],
        gallons: { returned: 0, damaged: 0, issued: 0 },
      },
      { depositedCashIdr: 0, stock: [], note: null },
    );
    expect(report.sales).toEqual({
      lines: [],
      reseller: null,
      free: { units: 0, gallons: 0 },
      otherDiscountIdr: 0,
      ongkir: { notas: 0, gallons: 0, amountIdr: 0 },
      adjustmentIdr: 0,
      gallons: 0,
      revenueIdr: 0,
    });
    expect(report.deposit).toEqual({ cashInIdr: 0, outIdr: 0, expectedIdr: 0, depositedIdr: 0, differenceIdr: 0 });
    expect(report.notas).toEqual([]);
    expect(report.cashiers).toEqual([]);
    expect(report.couriers).toEqual([]);
    expect(report.attention).toEqual([
      { code: 'METER_NOT_READ' },
      { code: 'STOCK_NOT_COUNTED', detail: 'GALON_KOSONG, TUTUP, SEGEL, TISU' },
    ]);
  });
});
