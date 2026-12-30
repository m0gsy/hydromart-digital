import type { ClosingReport } from '@/lib/types';

/*
 * The figures of the 27 Dec fixture in services/depot-service/test/unit/closing.spec.ts:
 * 70 gallons, Rp475.000, Rp431.000 to hand in, Rp322.000 handed in. Names are invented.
 */
export const closingReport = (over: Partial<ClosingReport> = {}): ClosingReport => ({
  version: 1,
  depotId: 'd1',
  depotName: 'Depot Contoh',
  date: '2026-12-27',
  summary: {
    gallonsSold: 70,
    revenueIdr: 475_000,
    cashToDepositIdr: 431_000,
    depositedCashIdr: 322_000,
    cashDifferenceIdr: -109_000,
    meterVarianceGallons: 1.5,
  },
  meter: {
    openingM3: 1354.733,
    closingM3: 1356.092,
    openedAt: '2026-12-27T00:00:00.000Z',
    closedAt: '2026-12-27T14:00:00.000Z',
    openedByName: 'Petugas Pagi',
    closedByName: 'Petugas Malam',
    meterLiters: 1359,
    meterGallons: 71.5,
    gallonsSold: 70,
    varianceGallons: 1.5,
    varianceIdr: 12_000,
    overTolerance: false,
    tankPct: 80,
  },
  sales: {
    lines: [
      { kind: 'KASIR', productName: 'Air Galon 19L', unitPriceIdr: 8000, quantity: 23, amountIdr: 184_000, isGallon: true },
      { kind: 'KASIR', productName: 'Air Galon 19L', unitPriceIdr: 7000, quantity: 3, amountIdr: 21_000, isGallon: true },
      { kind: 'ANTARAN', productName: 'Air Galon 19L', unitPriceIdr: 8000, quantity: 11, amountIdr: 88_000, isGallon: true },
    ],
    reseller: { notas: 3, gallons: 25, otherUnits: 0, amountIdr: 150_000, avgGallonPriceIdr: 6000 },
    free: { units: 8, gallons: 8 },
    otherDiscountIdr: 0,
    ongkir: { notas: 8, gallons: 32, amountIdr: 32_000 },
    adjustmentIdr: 0,
    gallons: 70,
    revenueIdr: 475_000,
  },
  notas: [
    {
      id: 'n1',
      orderNumber: 'N-001',
      at: '2026-12-27T00:24:00.000Z',
      status: 'COMPLETED',
      countsAsSale: true,
      voidReason: null,
      kind: 'KASIR',
      buyer: 'Pembeli Satu',
      gallons: 4,
      freeGallons: 1,
      totalIdr: 36_000,
      methods: ['CASH'],
      cashierName: 'Kasir Contoh',
      courierName: null,
    },
    {
      id: 'n2',
      orderNumber: 'N-002',
      at: '2026-12-27T01:00:00.000Z',
      status: 'VOIDED',
      countsAsSale: false,
      voidReason: 'salah ketik',
      kind: null,
      buyer: 'Pembeli Dua',
      gallons: 1,
      freeGallons: 0,
      totalIdr: 8000,
      methods: [],
      cashierName: 'Kasir Contoh',
      courierName: null,
    },
  ],
  cashiers: [
    { cashierId: 'c1', name: 'Kasir Contoh', notas: 26, gallons: 70, revenueIdr: 475_000, cashIdr: 475_000, nonCashIdr: 0 },
  ],
  couriers: [
    {
      courierId: 'k1',
      name: 'Kurir Contoh',
      delivered: 8,
      failed: 0,
      gallons: 32,
      ongkirIdr: 32_000,
      cashCollectedIdr: 120_000,
      expectedIdr: 120_000,
      depositedIdr: 120_000,
      shortfallIdr: 0,
      settlements: 1,
    },
  ],
  moneyIn: {
    cashCounterIdr: 355_000,
    cashDeliveryIdr: 120_000,
    cashIdr: 475_000,
    qrisIdr: 0,
    transferIdr: 0,
    otherIdr: 0,
    nonCashIdr: 0,
    nonCashRows: [],
  },
  moneyOut: {
    totalIdr: 44_000,
    fuelIdr: 12_000,
    kasbonIdr: 0,
    otherIdr: 0,
    ongkirIdr: 32_000,
    items: [
      { kind: 'FUEL', id: 'f1', label: 'Bensin motor', amountIdr: 12_000, at: '2026-12-27T04:51:00.000Z', requestedBy: 'Kurir Contoh', approvedBy: 'Atasan Contoh', notas: null, gallons: null },
      { kind: 'ONGKIR', id: 'k1', label: 'Kurir Contoh', amountIdr: 32_000, at: null, requestedBy: null, approvedBy: null, notas: 8, gallons: 32 },
    ],
  },
  deposit: { cashInIdr: 475_000, outIdr: 44_000, expectedIdr: 431_000, depositedIdr: 322_000, differenceIdr: -109_000 },
  gallons: { returned: 66, damaged: 1, issued: 70 },
  stock: [
    { item: 'GALON_KOSONG', openingQty: 100, openingDate: '2026-12-24', receivedQty: 0, usedQty: 5, expectedQty: null, countedQty: 95, differenceQty: null },
    { item: 'TUTUP', openingQty: 500, openingDate: '2026-12-26', receivedQty: 0, usedQty: 70, expectedQty: 430, countedQty: 425, differenceQty: -5 },
    { item: 'SEGEL', openingQty: null, openingDate: null, receivedQty: null, usedQty: 70, expectedQty: null, countedQty: null, differenceQty: null },
    { item: 'TISU', openingQty: null, openingDate: null, receivedQty: 0, usedQty: null, expectedQty: null, countedQty: 3, differenceQty: null },
  ],
  attention: [
    { code: 'CASH_DIFFERENCE', amountIdr: -109_000 },
    { code: 'STOCK_DIFFERENCE', detail: 'TUTUP', count: -5 },
  ],
  note: 'PB dan kasbon belum dicatat',
  ...over,
});

/** An open day as the server composes it: nothing typed yet. */
export const openReport = (over: Partial<ClosingReport> = {}): ClosingReport => {
  const full = closingReport();
  return closingReport({
    summary: { ...full.summary, depositedCashIdr: null, cashDifferenceIdr: null },
    deposit: { ...full.deposit, depositedIdr: null, differenceIdr: null },
    stock: full.stock.map((s) => ({ ...s, countedQty: null, differenceQty: null, receivedQty: null })),
    attention: [
      { code: 'DEPOSIT_NOT_ENTERED' },
      { code: 'METER_NOT_CLOSED' },
      { code: 'STOCK_OPENING_OLD', detail: 'GALON_KOSONG' },
    ],
    note: null,
    ...over,
  });
};

/** A day whose sales and money could not be read. */
export const unreadReport = (): ClosingReport =>
  openReport({
    summary: { gallonsSold: null, revenueIdr: null, cashToDepositIdr: null, depositedCashIdr: null, cashDifferenceIdr: null, meterVarianceGallons: null },
    meter: null,
    sales: null,
    notas: null,
    cashiers: null,
    couriers: null,
    moneyIn: null,
    moneyOut: null,
    deposit: { cashInIdr: null, outIdr: null, expectedIdr: null, depositedIdr: null, differenceIdr: null },
    attention: [{ code: 'SOURCE_UNREADABLE', detail: 'sales, payments' }],
  });
