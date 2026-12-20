// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, getCached, downloadCsv, downloadXlsx } = vi.hoisted(() => ({
  get: vi.fn(),
  getCached: vi.fn(),
  downloadCsv: vi.fn(),
  downloadXlsx: vi.fn(),
}));

const auth = { customer: null as { id: string; role: string } | null };

vi.mock('@/lib/api', () => ({
  api: { get, getCached },
  ApiError: class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock('@/lib/csv', async (orig) => ({
  ...(await orig<typeof import('@/lib/csv')>()),
  downloadCsv,
}));
vi.mock('@/lib/xlsx', async (orig) => ({
  ...(await orig<typeof import('@/lib/xlsx')>()),
  downloadXlsx,
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: auth.customer, ready: true }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/hq/dashboard',
  useSearchParams: () => new URLSearchParams(),
}));

import { InsightDashboard } from '@/components/insight/insight-dashboard';
import { LocaleProvider } from '@/lib/locale-context';
import { ApiError } from '@/lib/api';

/**
 * The windows below follow from this instant: 2026-10-15 12:00 WIB. The page reads the clock
 * once, so pinning only `Date` is enough and leaves the timers the test waits on alone.
 */
const NOW = new Date('2026-10-15T05:00:00.000Z');
const THIS_MONTH_FROM = '2026-09-30T17:00:00.000Z';
const LAST_MONTH_FROM = '2026-08-31T17:00:00.000Z';
const LAST_YEAR_FROM = '2025-09-30T17:00:00.000Z';

const fromOf = (path: string): string | null => new URL(path, 'http://x').searchParams.get('from');

const exec = (revenue: number, orders: number, slaRate = 0.9) => ({
  from: null,
  to: null,
  sales: {
    granularity: 'monthly',
    from: null,
    to: null,
    buckets: [{ period: '2026-10', orderCount: orders, revenue }],
  },
  topCustomers: null,
  topDepots: null,
  deliverySla: {
    from: null,
    to: null,
    thresholdMinutes: 60,
    totalDelivered: 20,
    onTime: 18,
    breached: 2,
    slaRate,
    avgMinutes: 41.4,
    failedCount: 0,
  },
  sources: { order: 'ok', delivery: 'ok' },
});

/** What the services answer, keyed by what the URL asks for. */
function serve(overrides: Record<string, () => unknown> = {}) {
  get.mockImplementation((path: string) => {
    const p = String(path);
    for (const [needle, make] of Object.entries(overrides)) {
      if (p.includes(needle)) return Promise.resolve().then(make);
    }
    if (p.includes('/dashboard/executive')) {
      const from = fromOf(p);
      if (from === THIS_MONTH_FROM) return Promise.resolve(exec(1_100_000, 10));
      if (from === LAST_MONTH_FROM) return Promise.resolve(exec(1_000_000, 8));
      // A depot that did not exist a year ago: no base to compare with.
      if (from === LAST_YEAR_FROM) return Promise.resolve(exec(0, 0));
    }
    if (p.includes('/promotions/promo-rules/usage-value')) {
      return Promise.resolve([
        {
          promoRuleId: 'r1',
          orders: 12,
          totalDiscount: 240_000,
          lastAppliedAt: '2026-10-10T03:00:00.000Z',
          valuedOrders: 12,
          valuedDiscount: 240_000,
          grossOrderValue: 2_400_000,
          valueSource: 'ok',
        },
        {
          promoRuleId: 'r2',
          orders: 3,
          totalDiscount: 30_000,
          lastAppliedAt: null,
          valuedOrders: 0,
          valuedDiscount: 0,
          grossOrderValue: null,
          valueSource: 'unavailable',
        },
      ]);
    }
    if (p.includes('/promotions/promo-rules/usage')) {
      return Promise.resolve([
        {
          promoRuleId: 'r1',
          orders: 12,
          totalDiscount: 240_000,
          lastAppliedAt: '2026-10-10T03:00:00.000Z',
        },
        { promoRuleId: 'r2', orders: 3, totalDiscount: 30_000, lastAppliedAt: null },
      ]);
    }
    if (p.includes('/promotions/promo-rules') && !p.includes('/usage')) {
      return Promise.resolve([
        { id: 'r1', name: 'Diskon Galon Isi Ulang' },
        { id: 'r2', name: 'Gratis Ongkir' },
      ]);
    }
    if (p.includes('/forecast/sales')) {
      return Promise.resolve({
        depotId: 'd1',
        avgDaily: 500_000,
        trendSlope: 1,
        predictedDaily: [520_000, 530_000],
        predictedTotal: 1_050_000,
        history: [480_000, 500_000, 510_000],
      });
    }
    if (p.includes('/depots/api/v1/depots') && p.includes('limit=100')) {
      return Promise.resolve({
        items: [{ id: 'd1', name: 'Depot Satu', lat: -6.2, lng: 106.8, active: true }],
        total: 1,
      });
    }
    if (p.includes('/procurement/api/v1/purchase-orders')) {
      return Promise.resolve([
        {
          id: 'po1',
          depotId: 'd1',
          poNumber: 'PO-001',
          supplierId: 's1',
          supplierName: 'CV Galon Jaya',
          status: 'SENT',
          lines: [],
          subtotalIdr: 900_000,
          shippingIdr: 50_000,
          totalIdr: 950_000,
          expectedAt: '2026-10-20T00:00:00.000Z',
          receivedAt: null,
          createdAt: '2026-10-10T00:00:00.000Z',
        },
        {
          id: 'po2',
          depotId: 'd1',
          poNumber: 'PO-002',
          supplierId: 's1',
          supplierName: 'CV Galon Jaya',
          status: 'RECEIVED',
          lines: [],
          subtotalIdr: 100_000,
          shippingIdr: 0,
          totalIdr: 100_000,
          expectedAt: null,
          receivedAt: '2026-10-05T00:00:00.000Z',
          createdAt: '2026-10-01T00:00:00.000Z',
        },
      ]);
    }
    if (p.includes('/inventory/wastage')) {
      return Promise.resolve({
        depotId: 'd1',
        from: null,
        to: null,
        totalLossIdr: 45_000,
        byItem: [
          { label: 'Galon 19L', qty: 3, lossIdr: 45_000 },
          { label: 'Segel tutup', qty: 10 },
        ],
      });
    }
    if (p.includes('/incidents/api/v1/incidents')) {
      const status = new URL(p, 'http://x').searchParams.get('status');
      const base = {
        depotId: 'd1',
        type: 'OTHER',
        description: 'rahasia',
        reportedBy: 'u1',
        courierName: null,
        orderRef: 'HM-SECRET',
        customerPhone: '0811000111',
        hqTicketRef: null,
        resolutionNote: null,
        resolvedBy: null,
        resolvedAt: null,
        updatedAt: '2026-10-14T00:00:00.000Z',
      };
      return Promise.resolve(
        status === 'OPEN'
          ? [
              {
                ...base,
                id: 'i1',
                title: 'Listrik padam',
                severity: 'HIGH',
                status: 'OPEN',
                createdAt: '2026-10-14T00:00:00.000Z',
              },
            ]
          : [
              {
                ...base,
                id: 'i2',
                title: 'Galon bocor',
                severity: 'LOW',
                status: 'IN_PROGRESS',
                createdAt: '2026-10-13T00:00:00.000Z',
              },
            ],
      );
    }
    if (p.includes('/depots/api/v1/order-disputes')) {
      return Promise.resolve([
        {
          id: 'x1',
          depotId: 'd1',
          orderRef: 'HM-SECRET',
          customerName: 'Rahasia Pelanggan',
          category: 'NOT_RECEIVED',
          description: 'tidak sampai',
          amountIdr: 60_000,
          courierName: null,
          status: 'OPEN',
          resolution: null,
          resolutionNote: null,
          raisedBy: 'u1',
          resolvedBy: null,
          resolvedAt: null,
          createdAt: '2026-10-12T00:00:00.000Z',
          updatedAt: '2026-10-12T00:00:00.000Z',
        },
      ]);
    }
    if (p.includes('/approvals/api/v1/approvals/counts')) {
      return Promise.resolve({
        total: 3,
        byType: { OPNAME_VARIANCE: 2, DEPOSIT_REFUND: 1, COD_VARIANCE: 0, GALLON_VARIANCE: 0 },
      });
    }
    if (p.includes('/depots/api/v1/maintenance-items')) {
      return Promise.resolve([
        {
          id: 'm1',
          depotId: 'd1',
          name: 'Filter RO',
          category: 'RO',
          intervalDays: 90,
          lastServicedAt: null,
          nextDueAt: '2026-10-01T00:00:00.000Z',
          status: 'DUE',
          note: null,
          createdAt: '',
          updatedAt: '',
        },
        {
          id: 'm2',
          depotId: 'd1',
          name: 'Pompa',
          category: 'PUMP',
          intervalDays: 90,
          lastServicedAt: null,
          nextDueAt: '2027-01-01T00:00:00.000Z',
          status: 'HEALTHY',
          note: null,
          createdAt: '',
          updatedAt: '',
        },
      ]);
    }
    if (p.includes('/forecast/api/v1/forecast/depot/')) {
      return Promise.resolve([
        {
          productId: 'pr1',
          name: 'Galon isi ulang 19L',
          sku: 'G19',
          unit: 'galon',
          avgDaily: 42.5,
          trendSlope: 0.3,
          predictedTotal: 610,
          reorderSuggestion: 120,
        },
        {
          productId: 'pr2',
          name: 'Tutup galon',
          sku: 'T1',
          unit: null,
          avgDaily: 3,
          trendSlope: 0,
          predictedTotal: 42,
          reorderSuggestion: 0,
        },
      ]);
    }
    if (p.includes('/depots/api/v1/cashbook')) {
      return Promise.resolve({
        entries: [],
        summary: { inIdr: 1_500_000, outIdr: 400_000, netIdr: 1_100_000 },
      });
    }
    if (p.includes('/monthly-close')) {
      return Promise.resolve({
        close: null,
        missingDays: ['2026-10-01', '2026-10-02', '2026-10-03'],
      });
    }
    if (p.includes('/daily-close')) {
      const day = new URL(p, 'http://x').searchParams.get('businessDate');
      return Promise.resolve(
        day === '2026-10-15'
          ? {
              close: { businessDate: day, closedAt: '2026-10-15T14:00:00.000Z', reopenedAt: null },
              lateEntries: 2,
              lateAmountIdr: 80_000,
            }
          : {
              // Closed and then reopened: the books are open again.
              close: {
                businessDate: day,
                closedAt: '2026-10-14T14:00:00.000Z',
                reopenedAt: '2026-10-15T01:00:00.000Z',
              },
              lateEntries: 0,
              lateAmountIdr: 0,
            },
      );
    }
    if (p.includes('/deliveries/api/v1/settlements/unsettled')) {
      return Promise.resolve({
        since: '2026-09-15T00:00:00.000Z',
        deliveries: 3,
        amountIdr: 180_000,
        failedCashIdr: 0,
        failedCashSource: 'ok',
        couriers: [
          {
            driverId: 'drv-aaaaaa',
            deliveries: 2,
            failedCashIdr: 0,
            amountIdr: 140_000,
            oldestDeliveredAt: '2026-10-10T05:00:00.000Z',
          },
          {
            driverId: 'drv-bb',
            deliveries: 1,
            amountIdr: 40_000,
            oldestDeliveredAt: '2026-10-15T01:00:00.000Z',
          },
        ],
      });
    }
    if (p.includes('/deliveries/api/v1/settlements')) {
      const status = new URL(p, 'http://x').searchParams.get('status');
      const row = (id: string, deposited: number) => ({
        id,
        shiftId: 's1',
        driverId: 'drv-aaaaaa',
        depotId: 'd1',
        status,
        orderIds: [],
        expectedAmount: deposited,
        depositedAmount: deposited,
        variance: 0,
        chargedToDriver: false,
        note: null,
        verifiedBy: null,
        verifiedAt: null,
        createdAt: '2026-10-14T00:00:00.000Z',
        updatedAt: '2026-10-14T00:00:00.000Z',
      });
      return Promise.resolve(
        status === 'SUBMITTED' ? [row('c1', 120_000), row('c2', 80_000)] : [row('c3', 50_000)],
      );
    }
    if (p.includes('/deliveries/api/v1/deliveries?') && p.includes('status=FAILED')) {
      const mk = (id: string, reason: string | null, failedAt: string) => ({
        id,
        orderId: 'o' + id,
        orderNumber: 'HM-F' + id,
        driverId: 'drv-aaaaaa',
        depotId: 'd1',
        status: 'FAILED',
        destinationAddress: 'rahasia',
        destinationLat: null,
        destinationLng: null,
        lastLat: null,
        lastLng: null,
        lastLocationAt: null,
        assignedAt: failedAt,
        failedAt,
        failureReason: reason,
      });
      return Promise.resolve({
        items: [
          mk('1', 'Pelanggan tidak di tempat', '2026-10-14T03:00:00.000Z'),
          mk('2', ' pelanggan tidak di tempat ', '2026-10-13T03:00:00.000Z'),
          mk('3', 'Alamat tidak ketemu', '2026-10-12T03:00:00.000Z'),
          mk('4', null, '2026-10-11T03:00:00.000Z'),
          // Outside the month in view: left out of the count.
          mk('5', 'Pelanggan tidak di tempat', '2026-08-01T03:00:00.000Z'),
        ],
        total: 5,
        page: 1,
        limit: 100,
      });
    }
    if (p.includes('/deliveries/api/v1/deliveries?')) {
      const mk = (id: string, driverId: string) => ({
        id,
        orderId: 'o' + id,
        orderNumber: 'HM-' + id,
        driverId,
        depotId: 'd1',
        status: 'ON_DELIVERY',
        destinationAddress: 'rahasia',
        destinationLat: null,
        destinationLng: null,
        lastLat: null,
        lastLng: null,
        lastLocationAt: null,
        assignedAt: '2026-10-15T01:00:00.000Z',
      });
      return Promise.resolve({
        items: [mk('1', 'drv-aaaaaa'), mk('2', 'drv-aaaaaa'), mk('3', 'drv-bb')],
        total: 3,
        page: 1,
        limit: 100,
      });
    }
    if (p.includes('/reports/time-area')) {
      const heat = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
      heat[0]![8] = 4;
      heat[6]![23] = 2;
      return Promise.resolve({
        from: null,
        to: null,
        orders: 6,
        revenue: 600_000,
        heat,
        byWeekday: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
          weekday,
          orders: weekday === 0 ? 4 : weekday === 6 ? 2 : 0,
          revenue: weekday === 0 ? 400_000 : weekday === 6 ? 200_000 : 0,
        })),
        byArea: [
          { area: 'Bekasi', orders: 5, revenue: 500_000 },
          { area: 'Depok', orders: 1, revenue: 100_000 },
        ],
        otherAreas: { areas: 3, orders: 2, revenue: 80_000 },
      });
    }
    if (p.includes('/reports/recent-activity')) {
      return Promise.resolve({
        items: [
          {
            id: 'o1',
            orderNumber: 'HM-20261015-000001',
            status: 'ON_DELIVERY',
            total: 75_000,
            isWalkIn: false,
            depotId: 'd1',
            updatedAt: '2026-10-15T04:00:00.000Z',
          },
          {
            id: 'o2',
            orderNumber: 'HM-20261015-000002',
            status: 'VOIDED',
            total: 20_000,
            isWalkIn: true,
            depotId: null,
            updatedAt: '2026-10-15T03:00:00.000Z',
          },
        ],
      });
    }
    if (p.includes('/reports/status-summary')) {
      return Promise.resolve({
        from: null,
        to: null,
        window: { cancelRate: 0.2, orders: 10, walkIn: 3, app: 7, completed: 6 },
        live: { inProgress: 5, unrouted: 3, byStatus: { CONFIRMED: 2, ON_DELIVERY: 3 } },
      });
    }
    if (p.includes('/reports/revenue-by-category')) {
      return Promise.resolve({
        grouping: 'product',
        items: [
          {
            productId: 'p1',
            productName: 'Galon 19L',
            orderCount: 6,
            revenue: 750_000,
            share: 0.75,
          },
          {
            productId: 'p2',
            productName: 'Botol 600ml',
            orderCount: 4,
            revenue: 250_000,
            share: 0.25,
          },
        ],
      });
    }
    if (p.includes('/payments/revenue-by-method')) {
      return Promise.resolve([
        { method: 'QRIS', amount: 600_000, count: 5 },
        { method: 'CASH', amount: 400_000, count: 4 },
      ]);
    }
    if (p.includes('/inventory/low-stock')) {
      return Promise.resolve([
        {
          id: 'i1',
          depotId: 'd1',
          label: 'Tutup galon',
          quantity: 5,
          reserved: 0,
          available: 5,
          minimumStock: 20,
          hidden: false,
        },
        {
          id: 'i2',
          depotId: 'd2',
          label: 'Produk lama',
          quantity: 0,
          reserved: 0,
          available: 0,
          minimumStock: 10,
          hidden: true,
        },
      ]);
    }
    if (p.includes('/reports/depot-daily')) {
      return Promise.resolve({
        depotId: 'd1',
        date: '2026-10-15',
        cashInDrawerIdr: 750_000,
        codCollectedIdr: 320_000,
        perCashier: [{ cashierId: 'k1', label: 'Dewi', orders: 6, revenueIdr: 450_000 }],
        byHour: Array.from({ length: 24 }, (_, hour) => ({
          hour,
          orders: hour === 9 ? 4 : 0,
          revenueIdr: hour === 9 ? 400_000 : 0,
        })),
      });
    }
    if (p.includes('/customers/crm/dashboard')) {
      return Promise.resolve({
        counts: { baru: 4, aktif: 30, inactive: 6, total: 40 },
        repeatRatePct: 62.4,
        followUps: [
          {
            customerId: 'c9',
            name: 'Rahasia',
            phone: '0811',
            lastOrderAt: null,
            daysSinceLastOrder: 30,
            orderCount: 1,
          },
        ],
      });
    }
    if (p.includes('/loyalty/depot-summary')) {
      return Promise.resolve({
        depotId: 'd1',
        totalMembers: 25,
        pointsOutstanding: 4200,
        redeemedThisMonth: 300,
        tiers: { REGULAR: 15, SILVER: 7, GOLD: 3, PLATINUM: 0 },
      });
    }
    if (p.includes('/referrals/depot-summary')) {
      return Promise.resolve({
        depotId: 'd1',
        invited: 12,
        qualified: 5,
        conversionPct: 41.6,
        pointsAwarded: 500,
        topReferrers: [],
      });
    }
    if (p.includes('/forecast/churn')) {
      return Promise.resolve({
        customers: [
          { customerId: 'a', customerName: 'A', riskBand: 'HIGH' },
          { customerId: 'b', customerName: 'B', riskBand: 'HIGH' },
          { customerId: 'c', customerName: 'C', riskBand: 'LOW' },
        ],
      });
    }
    if (p.includes('/vouchers/burn-summary'))
      return Promise.resolve({ totalUsed: 1_250_000, byVoucher: {} });
    if (p.includes('/subscriptions/admin/summary')) {
      return Promise.resolve({
        activeSubscriptions: 18,
        activeSubscribers: 15,
        estMonthlyDeliveries: 72,
        plans: [],
      });
    }
    if (p.includes('/reports/depot-ratings')) {
      return Promise.resolve({
        depotId: 'd1',
        average: 4.5,
        count: 8,
        distribution: { '1': 0, '2': 0, '3': 1, '4': 2, '5': 5 },
        recent: [
          {
            customerName: 'Budi Santoso',
            stars: 5,
            comment: 'Cepat dan ramah',
            createdAt: '2026-10-14T01:00:00.000Z',
          },
        ],
      });
    }
    if (p.includes('/payments/unsettled-by-method')) {
      return Promise.resolve([
        { method: 'TRANSFER', amount: 900_000, count: 3 },
        { method: 'QRIS', amount: 100_000, count: 2 },
      ]);
    }
    if (p.includes('/payments/unsettled-aging')) {
      return Promise.resolve({
        asOf: '2026-10-15T05:00:00.000Z',
        buckets: ['0-1', '2-3', '4-7', '8+'],
        rows: [
          { method: 'TRANSFER', amounts: [500_000, 0, 0, 400_000], counts: [2, 0, 0, 1] },
          { method: 'QRIS', amounts: [100_000, 0, 0, 0], counts: [2, 0, 0, 0] },
        ],
      });
    }
    if (p.includes('/payments/refunds/queue'))
      return Promise.resolve({ items: [], total: 3, page: 1, limit: 1 });
    if (p.includes('/dashboard/network-pnl')) {
      return Promise.resolve({
        month: '2026-10',
        depots: [
          {
            depotId: 'd1',
            code: 'D1',
            name: 'Depot Satu',
            active: true,
            revenueIdr: 800_000,
            cogsIdr: 300_000,
            payrollIdr: null,
            courierCommissionIdr: 20_000,
            expenseClaimIdr: 5_000,
            refundIdr: 99_000,
            netProfitIdr: 123_456,
          },
        ],
        totals: {
          revenueIdr: 800_000,
          cogsIdr: 300_000,
          payrollIdr: null,
          courierCommissionIdr: 20_000,
          expenseClaimIdr: 5_000,
          refundIdr: 99_000,
          netProfitIdr: 123_456,
        },
      });
    }
    if (p.includes('/dashboard/monthly-pnl')) {
      return Promise.resolve({
        revenueIdr: 800_000,
        cogsIdr: null,
        grossProfitIdr: null,
        payrollIdr: 50_000,
        courierCommissionIdr: 0,
        expenseClaimIdr: 0,
        refundIdr: 0,
        netProfitIdr: null,
        netMarginPct: null,
      });
    }
    if (p.includes('/gallon-outstanding')) {
      return Promise.resolve([
        {
          depotId: 'd1',
          issued: 100,
          returned: 60,
          outstanding: 40,
          depositHeld: 4_000_000,
          depositRefunded: 2_400_000,
          netDeposit: 1_600_000,
        },
        {
          depotId: 'd2',
          issued: 50,
          returned: 10,
          outstanding: 90,
          depositHeld: 2_000_000,
          depositRefunded: 400_000,
          netDeposit: 1_600_000,
        },
      ]);
    }
    if (p.includes('/gallon-issues/summary'))
      return Promise.resolve({ issues: 12, gallons: 70, depositHeld: 3_500_000 });
    if (p.includes('/returns/summary'))
      return Promise.resolve({ returns: 9, gallons: 55, damaged: 2, depositRefunded: 2_750_000 });
    if (p.includes('/hr-reports/dashboard')) {
      return Promise.resolve({
        depotId: null,
        periodMonth: '2026-10',
        workDate: '2026-10-15',
        headcount: { total: 14, byStatus: [], byEmploymentStatus: [] },
        attendanceToday: [
          { key: 'PRESENT', count: 9 },
          { key: 'LATE', count: 2 },
          { key: 'ABSENT', count: 1 },
        ],
        payroll: {
          totals: {
            gross: 99_000_000,
            totalBonus: 0,
            totalDeduction: 0,
            net: 88_000_000,
            count: 14,
          },
          byStatus: [
            { key: 'DRAFT', count: 4 },
            { key: 'PAID', count: 10 },
          ],
        },
        documentsExpiring: [
          {
            employeeId: 'e1',
            employeeCode: 'E1',
            fullName: 'Rina Dokumen',
            type: 'KTP',
            expiresAt: '2026-10-20',
          },
        ],
        employmentsEnding: [
          {
            employeeId: 'e2',
            employeeCode: 'E2',
            fullName: 'Tono Kontrak',
            employmentStatus: 'CONTRACT',
            contractEndDate: '2026-10-30',
          },
        ],
      });
    }
    if (p.includes('/cashier-shifts')) {
      return Promise.resolve({
        open: [
          {
            id: 's1',
            depotId: 'd1',
            cashierId: 'k1',
            cashierName: 'Dewi',
            status: 'OPEN',
            openingFloat: 100_000,
            openedAt: '2026-10-15T01:00:00.000Z',
            closedAt: null,
            countedCash: null,
            expectedCash: null,
            variance: null,
            note: null,
          },
        ],
        closed: [
          {
            id: 's2',
            depotId: 'd1',
            cashierId: 'k2',
            cashierName: 'Eko',
            status: 'CLOSED',
            openingFloat: 100_000,
            openedAt: '2026-10-14T01:00:00.000Z',
            closedAt: '2026-10-14T10:00:00.000Z',
            countedCash: 480_000,
            expectedCash: 500_000,
            variance: -20_000,
            note: null,
          },
          {
            id: 's3',
            depotId: 'd1',
            cashierId: 'k3',
            cashierName: 'Fani',
            status: 'CLOSED',
            openingFloat: 100_000,
            openedAt: '2026-10-13T01:00:00.000Z',
            closedAt: '2026-10-13T10:00:00.000Z',
            countedCash: 300_000,
            expectedCash: 300_000,
            variance: 0,
            note: null,
          },
        ],
      });
    }
    if (p.includes('/deliveries/api/v1/shifts')) {
      return Promise.resolve([
        { id: 'h1', driverId: 'drv-aaaaaa', depotId: 'd1', status: 'ONLINE' },
        { id: 'h2', driverId: 'drv-bbbbbb', depotId: 'd1', status: 'ONLINE' },
        { id: 'h3', driverId: 'drv-cccccc', depotId: 'd1', status: 'BREAK' },
        { id: 'h4', driverId: 'drv-dddddd', depotId: 'd1', status: 'ENDED' },
      ]);
    }
    if (p.includes('/reports/depot-team')) {
      return Promise.resolve({
        from: '',
        to: '',
        couriers: [
          { driverId: 'drv-aaaaaa', delivered: 30, onTimeRate: 0.9, failed: 2, rating: 4.8 },
          { driverId: 'drv-bbbbbb', delivered: 0, onTimeRate: 0, failed: 0, rating: null },
        ],
        operators: [],
      });
    }
    if (p.includes('/deliveries/api/v1/commission')) {
      return Promise.resolve({
        depotId: 'd1',
        from: '',
        to: '',
        couriers: [
          {
            courierId: 'drv-aaaaaa',
            delivered: 30,
            paidDeliveries: 30,
            grossIdr: 300_000,
            shortfallIdr: 15_000,
            netIdr: 285_000,
          },
        ],
        totalIdr: null,
        source: 'unavailable',
      });
    }
    if (p.includes('/auth/api/v1/auth/drivers')) {
      return Promise.resolve([{ id: 'drv-aaaaaa', fullName: 'Agus Kurir' }]);
    }
    if (p.includes('/reports/meter/')) {
      return Promise.resolve([
        {
          day: '2026-10-13',
          meterLiters: 1000,
          soldLiters: 900,
          varianceLiters: 100,
          varianceGallons: 5,
          roYieldPct: 60,
        },
        {
          day: '2026-10-14',
          meterLiters: 1200,
          soldLiters: 1250,
          varianceLiters: -50,
          varianceGallons: -2.5,
          roYieldPct: 70,
        },
        {
          day: '2026-10-15',
          meterLiters: null,
          soldLiters: 400,
          varianceLiters: null,
          varianceGallons: null,
          roYieldPct: null,
        },
      ]);
    }
    if (p.includes('/reports/rating-by-depot')) {
      return Promise.resolve({
        from: null,
        to: null,
        items: [
          { depotId: 'd1', rating: 4.5, reviewCount: 10 },
          { depotId: 'd2', rating: 3.5, reviewCount: 10 },
        ],
      });
    }
    if (p.includes('/reports/sales') && p.includes('granularity=monthly')) {
      return Promise.resolve({
        granularity: 'monthly',
        from: null,
        to: null,
        buckets: [
          { period: '2026-08', orderCount: 9, revenue: 900_000 },
          { period: '2026-09', orderCount: 7, revenue: 600_000 },
        ],
      });
    }
    if (p.includes('/reports/sales')) {
      return Promise.resolve({
        granularity: 'daily',
        from: null,
        to: null,
        buckets: [
          { period: '2026-10-01', orderCount: 4, revenue: 400_000 },
          { period: '2026-10-02', orderCount: 6, revenue: 700_000 },
        ],
      });
    }
    if (p.includes('/dashboard/network')) {
      return Promise.resolve({
        from: null,
        to: null,
        depots: [
          {
            depotId: 'd1',
            code: 'D1',
            name: 'Depot Satu',
            active: true,
            revenue: 800_000,
            orderCount: 6,
            lowStockCount: 2,
            slaRate: 0.95,
            avgMinutes: 38,
          },
          {
            depotId: 'd2',
            code: 'D2',
            name: 'Depot Dua',
            active: true,
            revenue: 300_000,
            orderCount: 4,
            lowStockCount: 1,
            slaRate: 0.7,
            avgMinutes: 61,
          },
          {
            depotId: 'd3',
            code: 'D3',
            name: 'Depot Tiga',
            active: true,
            revenue: 100_000,
            orderCount: 1,
            lowStockCount: 0,
            slaRate: null,
            avgMinutes: null,
          },
        ],
        sources: { depot: 'ok', order: 'ok', delivery: 'ok', inventory: 'ok' },
      });
    }
    return Promise.resolve(null);
  });
  getCached.mockResolvedValue([
    { id: 'd1', name: 'Depot Satu' },
    { id: 'd2', name: 'Depot Dua' },
  ]);
}

const asRole = (role: string) => {
  auth.customer = { id: 'u-1', role };
};
const requested = (needle: string) => get.mock.calls.some((c) => String(c[0]).includes(needle));
const renderPage = () => render(<InsightDashboard />, { wrapper: LocaleProvider });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  get.mockReset();
  getCached.mockReset();
  auth.customer = null;
  window.history.replaceState(null, '', '/hq/dashboard');
  serve();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('the dashboard for head office', () => {
  it('shows each headline number from the right source, with the windows it compares against', async () => {
    asRole('HEAD_OFFICE');
    renderPage();

    // Revenue: the month's buckets, summed.
    expect(await screen.findByText(/1\.100\.000/)).toBeTruthy();
    // vs last month: 1.100.000 against 1.000.000 is +10%.
    // Once on the revenue card and once in the one-line reading above it.
    expect((await screen.findAllByText(/naik 10,0%/)).length).toBeGreaterThanOrEqual(1);
    // vs last year there is no base, which is NOT "unchanged".
    expect((await screen.findAllByText(/Belum ada data pembanding/)).length).toBeGreaterThan(0);
    // The cancellation rate, the weighted rating and the on-time delivery.
    expect(await screen.findByText('20%')).toBeTruthy();
    expect(await screen.findByText('4,00')).toBeTruthy();
    expect(await screen.findByText('90%')).toBeTruthy();
  });

  it('writes the one-line reading from the numbers and not from a template that always says "up"', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    expect(
      await screen.findByText(
        'Omzet naik 10,0% dan jumlah pesanan naik 25,0% dibanding periode lalu.',
      ),
    ).toBeTruthy();
  });

  it('puts every chart value in the document, not only in the picture', async () => {
    asRole('HEAD_OFFICE');
    const { container } = renderPage();
    await screen.findByText(/1\.100\.000/);
    await waitFor(() => expect(container.querySelector('.sr-only table')).not.toBeNull());
    const text = container.querySelector('.sr-only table')?.textContent ?? '';
    expect(text).toContain('2026-10-01');
    expect(text).toContain('2026-10-02');
  });

  it('flags what needs doing now, and says nothing is wrong only when nothing is', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    expect(await screen.findByText('Pesanan belum dapat kurir')).toBeTruthy();
    expect(await screen.findByText('Item stok menipis')).toBeTruthy();
    expect(screen.queryByText('Tidak ada yang perlu ditindak sekarang.')).toBeNull();
  });

  it('lists the top depots by revenue with names, highest first', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    const first = await inList('Depot Satu');
    const second = await inList('Depot Dua');
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('asks the server for a window that starts at 00:00 WIB and carries both bounds', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    await screen.findByText(/1\.100\.000/);
    const q = new URL(
      String(get.mock.calls.find((c) => String(c[0]).includes('/reports/status-summary'))?.[0]),
      'http://x',
    ).searchParams;
    expect(q.get('from')).toBe(THIS_MONTH_FROM);
    expect(q.get('to')).toBe('2026-10-31T17:00:00.000Z');
  });
});

describe('a role that holds only some of the capabilities', () => {
  it('shows the headline numbers to finance without ever calling the order reports it cannot read', async () => {
    asRole('FINANCE');
    renderPage();
    expect(await screen.findByText(/1\.100\.000/)).toBeTruthy();
    expect(requested('/reports/status-summary')).toBe(false);
    expect(requested('/reports/rating-by-depot')).toBe(false);
    expect(requested('/reports/sales')).toBe(false);
  });

  it('opens nothing for a role with no dashboard section, and says so', () => {
    asRole('CUSTOMER');
    renderPage();
    expect(screen.getByText('Akun ini belum punya bagian dasbor yang bisa dibuka.')).toBeTruthy();
    expect(get).not.toHaveBeenCalled();
  });

  it('shows a skeleton, not the denied state, until the session has loaded', () => {
    auth.customer = null;
    const { container } = renderPage();
    expect(screen.queryByText('Akun ini belum punya bagian dasbor yang bisa dibuka.')).toBeNull();
    expect(container.firstElementChild).not.toBeNull();
  });
});

describe('when a widget cannot be shown', () => {
  it('hides a widget the server refuses instead of reporting a permission as an outage', async () => {
    asRole('HEAD_OFFICE');
    serve({
      '/reports/rating-by-depot': () => {
        throw new ApiError(403, 'forbidden');
      },
    });
    renderPage();
    await screen.findByText(/1\.100\.000/);
    await screen.findByText('20%');
    expect(screen.queryByText('Rating pelanggan')).toBeNull();
    expect(screen.queryByText(/gagal dimuat/i)).toBeNull();
  });

  it('keeps a failed number honest: a dash, never a zero', async () => {
    asRole('HEAD_OFFICE');
    serve({
      '/dashboard/executive': () => {
        throw new ApiError(500, 'boom');
      },
    });
    renderPage();
    // Revenue, orders, average and on-time delivery all have nothing to show.
    await waitFor(() => expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(4));
    expect(screen.queryByText('Rp 0')).toBeNull();
  });
});

describe('the period controls', () => {
  it('refuses an over-long custom range without asking the server', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    await screen.findByText(/1.100.000/);

    fireEvent.click(screen.getByRole('button', { name: 'Rentang' }));
    // Today..today is a fine window, and is asked for. Wait for THAT, then watch what follows.
    await waitFor(() => expect(requested('/dashboard/executive?from=2026-10-14T17')).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    get.mockClear();

    const inputs = document.querySelectorAll('input[type="date"]');
    fireEvent.change(inputs[0] as HTMLInputElement, { target: { value: '2024-01-01' } });
    fireEvent.change(inputs[1] as HTMLInputElement, { target: { value: '2026-01-01' } });

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(requested('/dashboard/executive')).toBe(false);
    expect(requested('/reports/')).toBe(false);
  });

  it('asks for the new window when the period changes, and drops the old answer', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    await screen.findByText(/1\.100\.000/);
    get.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Hari ini' }));
    await waitFor(() => expect(requested('/dashboard/executive')).toBe(true));
    const from = fromOf(
      String(get.mock.calls.find((c) => String(c[0]).includes('/dashboard/executive'))?.[0]),
    );
    // Today starts at 00:00 WIB = 17:00 UTC the evening before.
    expect(from).toBe('2026-10-14T17:00:00.000Z');
  });

  it('only offers the depot picker when there is a choice to make', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    expect(await screen.findByLabelText('Depot')).toBeTruthy();
    cleanup();
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText(/1\.100\.000/);
    expect(screen.queryByLabelText('Depot')).toBeNull();
  });
});

describe('a single depot', () => {
  it('asks the target of that depot for the month in view, and shows the achievement', async () => {
    asRole('MANAGER');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    serve({
      '/depot-targets': () => ({
        id: 't',
        depotId: 'd1',
        month: '2026-10',
        revenueTargetIdr: 2_200_000,
      }),
    });
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    // 1.100.000 of 2.200.000 is half of the target.
    expect(await screen.findByText('50%')).toBeTruthy();
    const call = String(get.mock.calls.find((c) => String(c[0]).includes('/depot-targets'))?.[0]);
    expect(call).toContain('depotId=d1');
    expect(call).toContain('month=2026-10');
  });

  it('says the target is not set instead of drawing an empty gauge', async () => {
    asRole('MANAGER');
    serve({ '/depot-targets': () => null });
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText('Target belum diisi untuk depot dan bulan ini.')).toBeTruthy();
  });

  it('does not ask for a target until one depot is in view, and says why', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    await screen.findByText(/1\.100\.000/);
    expect(requested('/depot-targets')).toBe(false);
    expect(screen.getByText('Pilih satu depot untuk melihat targetnya.')).toBeTruthy();
  });
});

describe('review fixes', () => {
  it('survives switching a long window from months to weeks (no Invalid Date from a monthly series)', async () => {
    asRole('HEAD_OFFICE');
    const { container } = renderPage();
    await screen.findByText(/1.100.000/);
    fireEvent.click(screen.getByRole('button', { name: 'Rentang' }));
    await waitFor(() => expect(document.querySelectorAll('input[type="date"]')).toHaveLength(2));
    const inputs = document.querySelectorAll('input[type="date"]');
    fireEvent.change(inputs[0] as HTMLInputElement, { target: { value: '2026-08-01' } });
    fireEvent.change(inputs[1] as HTMLInputElement, { target: { value: '2026-09-29' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Bulan' }));
    await waitFor(() =>
      expect(container.querySelector('.sr-only table')?.textContent).toContain('2026-08'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Minggu' }));
    // 1 October 2026 is a Thursday: its week is labelled by Monday the 28th.
    await waitFor(() =>
      expect(container.querySelector('.sr-only table')?.textContent).toContain('2026-09-28'),
    );
    expect(container.textContent).not.toMatch(/Invalid|NaN/);
  });

  it('says the comparison is cut when the period is still running, and not otherwise', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    expect(await screen.findByText(/belum selesai, jadi pembandingnya dipotong/)).toBeTruthy();
    // The windows asked for are 15 days (through the 15th), not the whole of September.
    await waitFor(() => expect(requested('/dashboard/executive?from=2026-08-31T17')).toBe(true));
    const prevCall = String(
      get.mock.calls.find((c) =>
        String(c[0]).includes('/dashboard/executive?from=2026-08-31T17'),
      )?.[0],
    );
    expect(new URL(prevCall, 'http://x').searchParams.get('to')).toBe('2026-09-15T17:00:00.000Z');
  });

  it('does not compare a day that has not ended: no windows are asked for, and it says there is no base', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    await screen.findByText(/1.100.000/);
    get.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Hari ini' }));
    await waitFor(() => expect(requested('/dashboard/executive?from=2026-10-14T17')).toBe(true));
    expect(requested('from=2026-10-13T17')).toBe(false);
    expect(screen.queryByText(/belum selesai, jadi pembandingnya/)).toBeNull();
  });

  it('does not call it all clear when a source failed, only when every source answered and found nothing', async () => {
    asRole('HEAD_OFFICE');
    serve({
      '/dashboard/network': () => {
        throw new ApiError(500, 'down');
      },
      '/reports/status-summary': () => ({
        window: { cancelRate: 0 },
        live: { inProgress: 0, unrouted: 0, byStatus: {} },
      }),
    });
    renderPage();
    await screen.findByText(/1.100.000/);
    await waitFor(() => expect(screen.getByText('Pesanan belum dapat kurir')).toBeTruthy());
    expect(screen.queryByText('Tidak ada yang perlu ditindak sekarang.')).toBeNull();
  });

  it('says all clear when every source answered with nothing to do', async () => {
    asRole('HEAD_OFFICE');
    serve({
      '/dashboard/network': () => ({
        depots: [
          { depotId: 'd1', name: 'Depot Satu', revenue: 1, orderCount: 1, lowStockCount: 0 },
        ],
        sources: {},
      }),
      '/reports/status-summary': () => ({
        window: { cancelRate: 0 },
        live: { inProgress: 0, unrouted: 0, byStatus: {} },
      }),
    });
    renderPage();
    expect(await screen.findByText('Tidak ada yang perlu ditindak sekarang.')).toBeTruthy();
  });
});

const openTab = (tab: string) => window.history.replaceState(null, '', `/hq/dashboard?tab=${tab}`);
// The names also sit in the depot picker's options, which are there first: wait for the LIST.
const inList = (name: string) =>
  waitFor(() => {
    const el = screen.queryAllByText(name).find((e) => e.tagName !== 'OPTION');
    expect(el).toBeTruthy();
    return el as HTMLElement;
  });

describe('the sales tab', () => {
  it('splits revenue by product and by payment method, in words and numbers', async () => {
    asRole('HEAD_OFFICE');
    openTab('sales');
    renderPage();
    expect(await screen.findByText('Galon 19L')).toBeTruthy();
    expect(screen.getByText('Botol 600ml')).toBeTruthy();
    // 750.000 of 1.000.000 is 75%, and the note says it is per product, not per category.
    expect(screen.getByText('75%')).toBeTruthy();
    expect(screen.getByText(/Per produk, bukan per kategori/)).toBeTruthy();
    // Payment methods are named for a person, not by their enum.
    expect(await screen.findByText('Tunai')).toBeTruthy();
    expect(screen.getByText('QRIS')).toBeTruthy();
    expect(screen.getByText(/tidak mengikuti pilihan depot/)).toBeTruthy();
  });

  it('shows how many orders came through the app and how many at the counter', async () => {
    asRole('HEAD_OFFICE');
    openTab('sales');
    renderPage();
    expect(await screen.findByText('Pesanan lewat aplikasi')).toBeTruthy();
    expect(screen.getByText('7 · 70%')).toBeTruthy();
    expect(screen.getByText('3 · 30%')).toBeTruthy();
  });

  it('lists the top customers by name', async () => {
    asRole('HEAD_OFFICE');
    openTab('sales');
    serve({
      '/dashboard/executive': () => ({
        ...exec(1, 1),
        topCustomers: {
          items: [
            { customerId: 'c1', customerName: 'Bu Sari', orderCount: 9, revenue: 500_000 },
            { customerId: 'c2', customerName: null, orderCount: 2, revenue: 100_000 },
          ],
        },
      }),
    });
    renderPage();
    expect(await screen.findByText('Bu Sari')).toBeTruthy();
    expect(screen.getByText('Tanpa nama')).toBeTruthy();
  });

  it('shows customer names only to a role that may read customers, and a rank to the rest', async () => {
    const withNames = () =>
      serve({
        '/dashboard/executive': () => ({
          ...exec(1, 1),
          topCustomers: {
            items: [{ customerId: 'c1', customerName: 'Bu Sari', orderCount: 9, revenue: 500_000 }],
          },
        }),
      });
    asRole('FINANCE');
    openTab('sales');
    withNames();
    renderPage();
    expect(await screen.findByText('Pelanggan 1')).toBeTruthy();
    expect(screen.queryByText('Bu Sari')).toBeNull();
    cleanup();
    asRole('HEAD_OFFICE');
    withNames();
    renderPage();
    expect(await screen.findByText('Bu Sari')).toBeTruthy();
  });

  it('gives finance the payment methods and nothing it cannot read', async () => {
    asRole('FINANCE');
    openTab('sales');
    renderPage();
    expect(await screen.findByText('Tunai')).toBeTruthy();
    expect(requested('/reports/')).toBe(false);
  });

  it('narrows the product split to the chosen depot but leaves the network-wide payments alone', async () => {
    asRole('HEAD_OFFICE');
    openTab('sales');
    renderPage();
    await screen.findByText('Galon 19L');
    get.mockClear();
    fireEvent.change(await screen.findByLabelText('Depot'), { target: { value: 'd1' } });
    await waitFor(() => expect(requested('/reports/revenue-by-category')).toBe(true));
    const product = String(
      get.mock.calls.find((c) => String(c[0]).includes('/revenue-by-category'))?.[0],
    );
    expect(new URL(product, 'http://x').searchParams.get('depotIds')).toBe('d1');
    expect(requested('/payments/revenue-by-method')).toBe(false);
  });
});

describe('the operations tab', () => {
  it('shows what is moving right now, with the part that still needs a courier flagged', async () => {
    asRole('HEAD_OFFICE');
    openTab('operations');
    renderPage();
    const card = (label: string) => screen.getByText(label).parentElement?.parentElement;
    expect(await screen.findByText('Dikonfirmasi')).toBeTruthy();
    // 5 in flight, 3 of them with no courier yet — and that count is the alarm colour.
    expect(card('Pesanan berjalan')?.textContent).toContain('5');
    expect(card('Pesanan belum dapat kurir')?.textContent).toContain('3');
    expect(card('Pesanan belum dapat kurir')?.querySelector('[class*="--danger"]')).not.toBeNull();
    expect(screen.getByText('Dalam pengiriman')).toBeTruthy();
  });

  it('ranks depots by on-time delivery, worst first, and puts one with no deliveries last as unmeasured', async () => {
    asRole('HEAD_OFFICE');
    openTab('operations');
    renderPage();
    const worst = await inList('Depot Dua');
    const best = await inList('Depot Satu');
    const none = await inList('Depot Tiga');
    expect(worst.compareDocumentPosition(best) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(best.compareDocumentPosition(none) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('belum ada pengiriman')).toBeTruthy();
  });

  it('lists low stock without the lines of deactivated products', async () => {
    asRole('HEAD_OFFICE');
    openTab('operations');
    renderPage();
    expect(await screen.findByText('Tutup galon')).toBeTruthy();
    expect(screen.getByText('sisa 5 / min 20')).toBeTruthy();
    expect(screen.queryByText('Produk lama')).toBeNull();
  });

  it("asks for today's orders by hour only once one depot is in view", async () => {
    asRole('HEAD_OFFICE');
    openTab('operations');
    renderPage();
    expect(
      await screen.findByText('Pilih satu depot untuk melihat pesanan per jam hari ini.'),
    ).toBeTruthy();
    expect(requested('/reports/depot-daily')).toBe(false);
    fireEvent.change(await screen.findByLabelText('Depot'), { target: { value: 'd1' } });
    expect(await screen.findByText('Pesanan masuk per jam hari ini')).toBeTruthy();
    const call = String(
      get.mock.calls.find((c) => String(c[0]).includes('/reports/depot-daily'))?.[0],
    );
    expect(call).toContain('depotId=d1');
    // Always today, whatever window the date bar holds.
    expect(call).toContain('date=2026-10-15');
  });

  it('lets a depot head see stock and the day by hour, and nothing it cannot read', async () => {
    asRole('KEPALA_DEPOT');
    openTab('operations');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText('Tutup galon')).toBeTruthy();
    expect(await screen.findByText('Pesanan masuk per jam hari ini')).toBeTruthy();
    expect(requested('/reports/status-summary')).toBe(false);
    expect(requested('/dashboard/')).toBe(false);
    // Its stock is asked for its own depot by name.
    const stock = String(
      get.mock.calls.find((c) => String(c[0]).includes('/inventory/low-stock'))?.[0],
    );
    expect(stock).toContain('depotId=d1');
  });
});

describe('the customers tab', () => {
  it('asks for a depot before the figures that belong to one, and shows the network ones at once', async () => {
    asRole('HEAD_OFFICE');
    openTab('customers');
    renderPage();
    expect(await screen.findByText(/Pilih satu depot untuk melihat data pelanggan/)).toBeTruthy();
    expect(requested('/customers/crm/dashboard')).toBe(false);
    // Voucher spend and subscriptions are the network's, so they do not wait for a depot.
    expect(await screen.findByText(/1\.250\.000/)).toBeTruthy();
    expect(screen.getByText('18')).toBeTruthy();
  });

  it('shows one depot’s customers, loyalty, referrals and reviews once it is chosen', async () => {
    asRole('HEAD_OFFICE');
    openTab('customers');
    renderPage();
    fireEvent.change(await screen.findByLabelText('Depot'), { target: { value: 'd1' } });
    expect(await screen.findByText('40')).toBeTruthy();
    expect(screen.getByText('62%')).toBeTruthy();
    expect(await screen.findByText('4200')).toBeTruthy();
    // Tiers are named for a person, not by their enum.
    expect(await screen.findByText('Reguler')).toBeTruthy();
    expect(screen.queryByText('REGULAR')).toBeNull();
    expect(await screen.findByText('42%')).toBeTruthy();
    // A review shows what was said and the initials of who said it, not the name.
    expect(await screen.findByText('Cepat dan ramah')).toBeTruthy();
    expect(screen.getByText('B. S.')).toBeTruthy();
    expect(screen.queryByText(/Budi Santoso/)).toBeNull();
    // The follow-up list holds names and phone numbers: it is not on this screen.
    expect(screen.queryByText('Rahasia')).toBeNull();
    expect(screen.queryByText('0811')).toBeNull();
  });

  it('counts customers at risk by band and says it is a list, not lost customers', async () => {
    asRole('HEAD_OFFICE');
    openTab('customers');
    renderPage();
    expect(await screen.findByText('Risiko tinggi')).toBeTruthy();
    expect(screen.getByText(/Dari 3 pelanggan paling berisiko yang dinilai/)).toBeTruthy();
  });

  it('gives marketing the network widgets and never asks for CRM or reviews it cannot read', async () => {
    asRole('MARKETING');
    openTab('customers');
    renderPage();
    expect(await screen.findByText(/1\.250\.000/)).toBeTruthy();
    expect(requested('/customers/crm/dashboard')).toBe(false);
    expect(requested('/reports/depot-ratings')).toBe(false);
    expect(requested('/subscriptions/admin/summary')).toBe(false);
  });
});

describe('the finance tab', () => {
  it('shows what has waited, in which bucket, with the numbers in the cells', async () => {
    asRole('HEAD_OFFICE');
    openTab('finance');
    renderPage();
    expect(await screen.findByText('Umur uang yang belum diselesaikan')).toBeTruthy();
    // Transfer: 500.000 fresh, 400.000 in the 8+ day bucket, 900.000 in all.
    expect(await screen.findByText(/500\.000/)).toBeTruthy();
    expect(screen.getAllByText(/900\.000/).length).toBeGreaterThan(0);
    expect(screen.getByText('8+ hari')).toBeTruthy();
    // The queue of big refunds waiting for head office.
    expect(await screen.findByText('3')).toBeTruthy();
  });

  it('shows the cost columns of the network P&L with a dash for what could not be read, and leaves out the unreliable ones', async () => {
    asRole('HEAD_OFFICE');
    openTab('finance');
    renderPage();
    expect(await screen.findByText('Laba rugi jaringan 2026-10')).toBeTruthy();
    expect(await screen.findByText('Harga pokok')).toBeTruthy();
    // Payroll was not readable: a dash, never Rp 0.
    expect((await screen.findAllByText('—')).length).toBeGreaterThan(0);
    // The refund and net-profit columns are not shown, nor their figures.
    expect(screen.queryByText('Refund')).toBeNull();
    expect(screen.queryByText(/123\.456/)).toBeNull();
    expect(screen.queryByText(/99\.000/)).toBeNull();
    expect(screen.getByText(/Kolom refund dan laba bersih tidak ditampilkan/)).toBeTruthy();
  });

  it('gives finance the unsettled money but no P&L, which needs a capability it does not hold', async () => {
    asRole('FINANCE');
    openTab('finance');
    renderPage();
    expect(await screen.findByText('Umur uang yang belum diselesaikan')).toBeTruthy();
    expect(requested('/dashboard/network-pnl')).toBe(false);
    expect(requested('/dashboard/monthly-pnl')).toBe(false);
  });

  it('says plainly that costs are incomplete instead of showing a profit', async () => {
    asRole('HEAD_OFFICE');
    openTab('finance');
    renderPage();
    fireEvent.change(await screen.findByLabelText('Depot'), { target: { value: 'd1' } });
    expect(await screen.findByText('Biaya belum lengkap')).toBeTruthy();
    const call = String(
      get.mock.calls.find((c) => String(c[0]).includes('/dashboard/monthly-pnl'))?.[0],
    );
    expect(call).toContain('depotId=d1');
    expect(call).toContain('month=2026-10');
  });

  it('does not call a profit incomplete just because there was no revenue to take a margin of', async () => {
    asRole('HEAD_OFFICE');
    openTab('finance');
    serve({
      '/dashboard/monthly-pnl': () => ({
        revenueIdr: 0,
        cogsIdr: 0,
        grossProfitIdr: 0,
        payrollIdr: 400_000,
        courierCommissionIdr: 0,
        expenseClaimIdr: 0,
        refundIdr: 0,
        netProfitIdr: -400_000,
        netMarginPct: null,
      }),
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Depot'), { target: { value: 'd1' } });
    // A real loss, stated as one, and no claim that the costs were missing.
    expect(await screen.findByText('Rp -400.000')).toBeTruthy();
    expect(screen.queryByText('Biaya belum lengkap')).toBeNull();
  });

  it('says the P&L month when the window is not a month', async () => {
    asRole('HEAD_OFFICE');
    openTab('finance');
    renderPage();
    await screen.findByText('Umur uang yang belum diselesaikan');
    expect(screen.queryByText(/Laba rugi dibaca per bulan/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Minggu ini' }));
    expect(
      await screen.findByText(/Laba rugi dibaca per bulan, jadi yang tampil adalah bulan 2026-10/),
    ).toBeTruthy();
  });
});

const pickDepot = async (id = 'd1') =>
  fireEvent.change(await screen.findByLabelText('Depot'), { target: { value: id } });

describe('the gallons tab', () => {
  it('ranks depots by empties still out, and totals every column for the network', async () => {
    asRole('HEAD_OFFICE');
    openTab('gallons');
    renderPage();
    const worst = await inList('Depot Dua');
    const other = await inList('Depot Satu');
    expect(worst.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 40 + 90 empties out, 3.200.000 net deposit between them.
    expect(await screen.findByText('130')).toBeTruthy();
    expect(screen.getAllByText(/3\.200\.000/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Semua dihitung sejak awal/)).toBeTruthy();
  });

  it('shows one depot’s gallon and deposit figures only once it is chosen, labelled as since the start', async () => {
    asRole('HEAD_OFFICE');
    openTab('gallons');
    renderPage();
    expect(await screen.findByText(/Pilih satu depot untuk melihat galon/)).toBeTruthy();
    expect(requested('/gallon-issues/summary')).toBe(false);
    await pickDepot();
    expect(await screen.findByText('70')).toBeTruthy();
    expect(screen.getByText('55')).toBeTruthy();
    expect((await screen.findAllByText('sejak awal')).length).toBeGreaterThan(0);
  });

  it('gives finance the network table and never asks for one depot’s summaries it cannot read', async () => {
    asRole('FINANCE');
    openTab('gallons');
    renderPage();
    expect(await inList('Depot Dua')).toBeTruthy();
    expect(requested('/gallon-issues/summary')).toBe(false);
    expect(requested('/returns/summary')).toBe(false);
  });
});

describe('the people tab', () => {
  it('shows who is at work today and what needs HR attention, without the payroll amounts', async () => {
    asRole('HEAD_OFFICE');
    openTab('people');
    renderPage();
    expect(await screen.findByText('Karyawan')).toBeTruthy();
    expect(await screen.findByText('9')).toBeTruthy();
    expect(screen.getByText('Rina Dokumen')).toBeTruthy();
    expect(screen.getByText('Tono Kontrak')).toBeTruthy();
    // Payroll: how many are in each status. The money is not on this screen.
    expect(screen.getByText('Draf')).toBeTruthy();
    expect(screen.getByText('Dibayar')).toBeTruthy();
    expect(screen.queryByText(/88\.000\.000/)).toBeNull();
    expect(screen.queryByText(/99\.000\.000/)).toBeNull();
  });

  it('hides the payroll widget from an HR viewer without payrollRead', async () => {
    asRole('SUPERVISOR');
    openTab('people');
    renderPage();
    expect(await screen.findByText('Karyawan')).toBeTruthy();
    expect(screen.queryByText('Draf')).toBeNull();
    expect(screen.queryByText('Dibayar')).toBeNull();
  });

  it('reads the payroll month from the window and asks for it by name', async () => {
    asRole('HEAD_OFFICE');
    openTab('people');
    renderPage();
    await screen.findByText('Karyawan');
    // Waited for, not read once: the heading can paint before the dashboard request is issued,
    // which made this fail about one run in three.
    await waitFor(() => {
      const call = get.mock.calls.find((c) => String(c[0]).includes('/hr-reports/dashboard'));
      expect(call).toBeDefined();
      expect(String(call?.[0])).toContain('periodMonth=2026-10');
    });
  });
});

describe('the cash tab', () => {
  it('lists the shifts with their variance and counts only the closed ones that are off', async () => {
    asRole('MANAGER');
    openTab('cash');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText('Eko')).toBeTruthy();
    // One closed shift is short by 20.000; the other balanced; the open one is not counted yet.
    expect(screen.getAllByText(/20\.000/).length).toBeGreaterThan(0);
    expect(screen.getByText('sedang buka')).toBeTruthy();
    const card = screen.getByText('Shift dengan selisih').parentElement?.parentElement;
    expect(card?.textContent).toContain('1');
  });

  it('asks for a depot first, and then reads the cash of THIS day', async () => {
    asRole('HEAD_OFFICE');
    openTab('cash');
    renderPage();
    // Head office holds the daily report but not the cashier shifts.
    expect(await screen.findByText(/Pilih satu depot untuk melihat kas/)).toBeTruthy();
    expect(requested('/cashier-shifts')).toBe(false);
    await pickDepot();
    await waitFor(() => expect(requested('/reports/depot-daily')).toBe(true));
    expect(requested('/cashier-shifts')).toBe(false);
  });
});

describe('the couriers tab', () => {
  it('counts the couriers on shift by status and leaves out the ones whose shift ended', async () => {
    asRole('HEAD_OFFICE');
    openTab('couriers');
    renderPage();
    const card = async (label: string) =>
      (await screen.findByText(label)).parentElement?.parentElement;
    await waitFor(async () => expect((await card('Kurir siaga'))?.textContent).toContain('2'));
    await waitFor(async () => expect((await card('Kurir istirahat'))?.textContent).toContain('1'));
    await waitFor(async () => expect((await card('Kurir offline'))?.textContent).toContain('0'));
  });

  it('names a courier from the depot’s driver list and falls back to words, never id characters, for one it cannot find', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect((await screen.findAllByText('Agus Kurir')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Kurir tanpa nama').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('drv-bb');
  });

  it('prefers the name the team report carries over the words, for a courier the roster lacks', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    const base = get.getMockImplementation() as (p: string) => Promise<unknown>;
    get.mockImplementation(async (p: string) => {
      const answer = (await base(p)) as { couriers?: { driverId: string }[] } | null;
      return p.includes('/reports/depot-team') && answer?.couriers
        ? {
            ...answer,
            couriers: answer.couriers.map((c) =>
              c.driverId === 'drv-bbbbbb' ? { ...c, courierName: 'Budi Fiktif' } : c,
            ),
          }
        : answer;
    });
    renderPage();
    expect((await screen.findAllByText('Budi Fiktif')).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('drv-bb');
    get.mockImplementation(base);
  });

  it.each(['SUPERVISOR', 'ASSISTANT_SUPERVISOR', 'DIREKTUR'])(
    'names the couriers for %s, who may read the roster but not the money',
    async (role) => {
      asRole(role);
      openTab('couriers');
      getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
      renderPage();
      // The load list is theirs (tracking); the names come from the roster they may read.
      expect((await screen.findAllByText('Agus Kurir')).length).toBeGreaterThan(0);
      expect(requested('/auth/api/v1/auth/drivers')).toBe(true);
      expect(screen.getAllByText('Kurir tanpa nama').length).toBeGreaterThan(0);
      expect(document.body.textContent).not.toContain('drv-');
      // Every pay and deposit figure stays behind `courierSettle`.
      expect(requested('/deliveries/api/v1/settlements')).toBe(false);
      expect(requested('/deliveries/api/v1/commission')).toBe(false);
    },
  );

  it('shows a dash for the on-time rate of a courier with no deliveries, never 0%', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findAllByText('Kurir tanpa nama');
    const row = screen
      .getAllByText('Kurir tanpa nama')
      .map((e) => e.closest('tr'))
      .find(Boolean)!;
    expect(row.textContent).not.toContain('0%');
    expect(row.textContent).toContain('—');
  });

  it('says the commission total is unavailable instead of inventing one', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText(/belum bisa dibaca dari layanan pembayaran/)).toBeTruthy();
    expect(screen.getByText(/selisih COD/)).toBeTruthy();
  });

  it('reads an unreadable payout service as unavailable, not as no commission', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    const base = get.getMockImplementation() as (p: string) => Promise<unknown>;
    get.mockImplementation((p: string) =>
      p.includes('/commission')
        ? Promise.resolve({ from: '', to: '', couriers: [], totalIdr: null, source: 'unavailable' })
        : base(p),
    );
    renderPage();
    expect(await screen.findByText(/belum bisa dibaca dari layanan pembayaran/)).toBeTruthy();
    expect(screen.queryByText('Belum ada komisi pada periode ini.')).toBeNull();
    get.mockImplementation(base);
  });

  it('always sends a start for the shifts on duty: the server has no default window', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText('Kurir siaga');
    // The heading renders before the shifts read is sent; wait for the read itself (this
    // assertion raced it, and failed once in CI and once locally).
    await waitFor(() =>
      expect(get.mock.calls.some((c) => String(c[0]).includes('/deliveries/api/v1/shifts'))).toBe(true),
    );
    const call = String(
      get.mock.calls.find((c) => String(c[0]).includes('/deliveries/api/v1/shifts'))?.[0],
    );
    expect(new URL(call, 'http://x').searchParams.get('from')).toBe('2026-10-14T17:00:00.000Z');
  });
});

describe('the meter tab', () => {
  it('shows the gap as an indication, counts only the days the meter was read, and flags the unread day', async () => {
    asRole('MANAGER');
    openTab('meter');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    // 100 L over one day and 50 L under on another: 50 L net, over the two days read.
    expect(await screen.findByText('50 L')).toBeTruthy();
    expect(screen.getByText('2 dari 3 hari tercatat')).toBeTruthy();
    const unread = screen.getByText('Hari dengan meter belum ditutup').parentElement?.parentElement;
    expect(unread?.textContent).toContain('1');
    // Yield averages the days it exists for (60 and 70), not the day with no reading.
    expect(screen.getByText('65%')).toBeTruthy();
  });

  it('sends both bounds, ends no later than tomorrow, and never asks for more than 92 days', async () => {
    asRole('MANAGER');
    openTab('meter');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText('Hari dengan meter belum ditutup');
    const q = new URL(
      String(get.mock.calls.find((c) => String(c[0]).includes('/reports/meter/'))?.[0]),
      'http://x',
    ).searchParams;
    // Plain WIB dates: the server slices to the UTC date, so an instant would start a day early.
    expect(q.get('from')).toBe('2026-10-01');
    // The month ends on 31 October but the meter has nothing after today.
    expect(q.get('to')).toBe('2026-10-15');
    expect(screen.queryByText(/lebih panjang dari yang dibaca server/)).toBeNull();
  });

  it('tells a reader that a window longer than the server reads was cut, and asks for the last 92 days', async () => {
    asRole('MANAGER');
    openTab('meter');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText('Hari dengan meter belum ditutup');
    fireEvent.click(screen.getByRole('button', { name: 'Rentang' }));
    const inputs = document.querySelectorAll('input[type="date"]');
    fireEvent.change(inputs[0] as HTMLInputElement, { target: { value: '2026-01-01' } });
    fireEvent.change(inputs[1] as HTMLInputElement, { target: { value: '2026-10-15' } });
    expect(await screen.findByText(/lebih panjang dari yang dibaca server/)).toBeTruthy();
    const calls = get.mock.calls.filter((c) => String(c[0]).includes('/reports/meter/'));
    const q = new URL(String(calls[calls.length - 1]?.[0]), 'http://x').searchParams;
    const days =
      (Date.parse(q.get('to') as string) - Date.parse(q.get('from') as string)) / 86_400_000;
    expect(days).toBeLessThanOrEqual(92);
    expect(q.get('to')).toBe('2026-10-15');
  });

  it('leaves a day with no closing reading out of the chart instead of plotting 0 L', async () => {
    asRole('MANAGER');
    openTab('meter');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText('65%');
    expect(document.body.textContent).toContain('2026-10-14');
    expect(document.body.textContent).not.toContain('2026-10-15');
  });

  it('does not ask a depot with no depot chosen, and says why', async () => {
    asRole('HEAD_OFFICE');
    openTab('meter');
    renderPage();
    expect(await screen.findByText(/Pilih satu depot untuk melihat meter air/)).toBeTruthy();
    expect(requested('/reports/meter/')).toBe(false);
  });
});

describe('the overview’s list of what is not available', () => {
  it('names the metrics that have no source instead of estimating them', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    expect(await screen.findByText('Tingkat churn pelanggan')).toBeTruthy();
    expect(screen.getByText('Konversi kampanye')).toBeTruthy();
  });
});

describe('the card menu', () => {
  it('shows the rows behind a table widget and downloads them as CSV', async () => {
    asRole('MANAGER');
    openTab('gallons');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await inList('Depot Satu');
    const card = screen.getByText('Galon beredar per depot').closest('div')!.parentElement!;
    fireEvent.click(card.querySelector('button[aria-label="Menu kartu"]') as HTMLElement);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Lihat data' }));
    const sheet = within(
      screen.getByRole('columnheader', { name: 'Galon dipinjamkan' }).closest('table')!,
    );
    expect(sheet.getByRole('columnheader', { name: 'Depot' })).toBeTruthy();
    // The depot reads by its name, never by its id.
    expect(sheet.getByRole('cell', { name: 'Depot Satu' })).toBeTruthy();
    expect(sheet.queryByRole('cell', { name: 'd1' })).toBeNull();

    fireEvent.click(card.querySelector('button[aria-label="Menu kartu"]') as HTMLElement);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unduh CSV' }));
    expect(downloadCsv).toHaveBeenCalledTimes(1);
    expect(String(downloadCsv.mock.calls[0]?.[0])).toMatch(
      /^galon-beredar-per-depot-\d{4}-\d{2}-\d{2}\.csv$/,
    );
  });
});

describe('the wall-screen view', () => {
  it('hides the controls and re-reads the figures every minute while the page is visible', async () => {
    asRole('HEAD_OFFICE');
    window.history.replaceState(null, '', '/hq/dashboard?tv=1');
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    const timers = vi.spyOn(globalThis, 'setInterval');
    renderPage();
    await screen.findByText(/1.100.000/);
    expect(screen.queryByRole('tablist')).toBeNull();
    // Dark whatever the reader chose, and the choice is given back on leaving.
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(screen.queryByRole('button', { name: 'Rentang' })).toBeNull();
    // Nobody can click a wall screen: no card menu and no link out.
    await screen.findByText('Omzet dan pesanan');
    expect(screen.queryByLabelText('Menu kartu')).toBeNull();
    expect(screen.queryByText('Lihat detail')).toBeNull();
    const tick = timers.mock.calls.find((c) => c[1] === 60_000)?.[0] as () => void;
    expect(tick).toBeTypeOf('function');
    const reads = () =>
      get.mock.calls.filter((c) => String(c[0]).includes('/dashboard/executive')).length;
    const before = reads();
    act(() => tick());
    await waitFor(() => expect(reads()).toBeGreaterThan(before));

    // A hidden page does not keep asking.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    const mid = reads();
    act(() => tick());
    await Promise.resolve();
    expect(reads()).toBe(mid);
    timers.mockRestore();
    cleanup();
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });
});

describe('the promo usage and forecast widgets', () => {
  it('ranks the rules by the discount given, with their names, and says what the numbers are', async () => {
    asRole('MANAGER');
    openTab('sales');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    const row = (await screen.findByText('Diskon Galon Isi Ulang')).closest('tr')!;
    expect(row.textContent).toContain('12');
    // 240.000 off 2.400.000 of orders is 10,0%.
    expect(row.textContent).toContain('10,0%');
    expect(row.textContent).toContain('2.400.000');
    expect(screen.getByText(/Ini bukan omzet tambahan/)).toBeTruthy();
    // A rule whose orders could not be valued shows dashes, never Rp 0 or 0%, and says why.
    const unknown = screen.getByText('Gratis Ongkir').closest('tr')!;
    expect(unknown.textContent).not.toContain('0,0%');
    expect(unknown.textContent).toContain('—');
    expect(screen.getByRole('status', { name: '' }).textContent).toMatch(/belum bisa dibaca/);
  });

  it('forecasts one depot’s revenue, and asks for a depot when there are several', async () => {
    asRole('MANAGER');
    openTab('sales');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText('Perkiraan 2 hari ke depan')).toBeTruthy();
    cleanup();

    getCached.mockResolvedValue([
      { id: 'd1', name: 'Depot Satu' },
      { id: 'd2', name: 'Depot Dua' },
    ]);
    renderPage();
    expect(await screen.findByText(/Pilih satu depot untuk melihat perkiraan omzet/)).toBeTruthy();
  });

  it('shows the depot map to head office only', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    expect(await screen.findByText('Peta depot')).toBeTruthy();
    cleanup();
    asRole('MANAGER');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText('Tingkat churn pelanggan');
    expect(screen.queryByText('Peta depot')).toBeNull();
  });
});

describe('the time and area tab', () => {
  it('names the busiest hour and day, draws the grid, and folds the small cities into one line', async () => {
    asRole('MANAGER');
    openTab('time');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    // Monday 08.00 has 4 orders, the most of any hour.
    expect(await screen.findByText('Sen 08.00')).toBeTruthy();
    expect(screen.getByRole('table', { name: /menurut hari dalam seminggu dan jam/ })).toBeTruthy();
    expect(screen.getByText('Dan 3 kota lain: 2 pesanan.')).toBeTruthy();
    expect(screen.getAllByText('Bekasi').length).toBeGreaterThan(0);
  });

  it('asks for the window with both bounds and the depot scope', async () => {
    asRole('MANAGER');
    openTab('time');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText('Sen 08.00');
    const q = new URL(
      String(get.mock.calls.find((c) => String(c[0]).includes('/reports/time-area'))?.[0]),
      'http://x',
    ).searchParams;
    expect(q.get('from')).toBe(THIS_MONTH_FROM);
    expect(q.get('to')).not.toBeNull();
  });

  it('says there are no orders instead of drawing an empty grid', async () => {
    asRole('MANAGER');
    openTab('time');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    serve({
      '/reports/time-area': () => ({
        from: null,
        to: null,
        orders: 0,
        revenue: 0,
        heat: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0)),
        byWeekday: [],
        byArea: [],
        otherAreas: null,
      }),
    });
    renderPage();
    expect(
      (await screen.findAllByText('Belum ada pesanan pada periode ini.')).length,
    ).toBeGreaterThan(0);
  });
});

describe('the recent activity feed', () => {
  it('lists the latest orders with their stage and channel, and no customer detail', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    const row = (await screen.findByText('HM-20261015-000001')).closest('li')!;
    expect(row.textContent).toContain('Dalam pengiriman');
    expect(row.textContent).toContain('aplikasi');
    const voided = screen.getByText('HM-20261015-000002').closest('li')!;
    expect(voided.textContent).toContain('Dibatalkan di kasir');
    expect(voided.textContent).toContain('kasir');
  });
});

describe('the stock and procurement tab', () => {
  it('counts the purchases still open with their value, and the loss for the period', async () => {
    asRole('MANAGER');
    openTab('stock');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    // PO-001 is sent and not received; PO-002 is history.
    const row = (await screen.findByText('PO-001')).closest('tr')!;
    expect(row.textContent).toContain('CV Galon Jaya');
    expect(row.textContent).toContain('Dikirim');
    expect(screen.queryByText('PO-002')).toBeNull();
    const open = screen.getByText('Pembelian berjalan').parentElement?.parentElement;
    expect(open?.textContent).toContain('1');
    expect(await screen.findByText('Galon 19L')).toBeTruthy();
    // An item with no selling price shows a quantity and no value, never Rp 0.
    const noPrice = screen.getByText('Segel tutup').closest('li')!;
    expect(noPrice.textContent).not.toMatch(/Rp/);
  });

  it('asks for a depot before it reads purchase orders or loss', async () => {
    asRole('HEAD_OFFICE');
    openTab('stock');
    renderPage();
    expect(
      await screen.findByText(/Pilih satu depot untuk melihat pesanan pembelian/),
    ).toBeTruthy();
    expect(requested('/procurement/api/v1/purchase-orders')).toBe(false);
    expect(requested('/inventory/wastage')).toBe(false);
  });
});

describe('the risk and compliance tab', () => {
  it('lists the open incidents worst first, and never draws who complained or what they wrote', async () => {
    asRole('MANAGER');
    openTab('risk');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    const first = (await screen.findByText('Listrik padam')).closest('li')!;
    expect(first.textContent).toContain('Berat');
    const all = document.body.textContent ?? '';
    expect(all.indexOf('Listrik padam')).toBeLessThan(all.indexOf('Galon bocor'));
    for (const secret of ['rahasia', 'HM-SECRET', '0811000111', 'Rahasia Pelanggan']) {
      expect(all).not.toContain(secret);
    }
  });

  it('shows disputes, approvals by type, and only the equipment that is overdue', async () => {
    asRole('MANAGER');
    openTab('risk');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText('Tidak diterima')).toBeTruthy();
    expect(await screen.findByText('Selisih stok opname')).toBeTruthy();
    expect(screen.queryByText('Selisih setoran COD')).toBeNull();
    expect(await screen.findByText('Filter RO')).toBeTruthy();
    expect(screen.queryByText('Pompa')).toBeNull();
  });

  it('reads an incident list that failed as a failure, not as no incidents', async () => {
    asRole('MANAGER');
    openTab('risk');
    serve({
      '/incidents/api/v1/incidents': () => {
        throw new ApiError(500, 'down');
      },
    });
    // serve() resets the depot list, so the single depot is set after it.
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText('Insiden terbuka', { selector: 'h2' });
    const card = screen
      .getByText('Insiden terbuka', { selector: 'h2' })
      .closest('div')!.parentElement!;
    await waitFor(() => expect(card.querySelector('button')).not.toBeNull());
    expect(screen.queryByText('Tidak ada insiden terbuka.')).toBeNull();
  });

  it('asks for a depot first', async () => {
    asRole('HEAD_OFFICE');
    openTab('risk');
    renderPage();
    await waitFor(() =>
      expect(screen.queryByText(/Pilih satu depot untuk melihat insiden/)).toBeTruthy(),
    );
    expect(requested('/incidents/api/v1/incidents')).toBe(false);
  });
});

describe('the Excel export', () => {
  it('builds a workbook from the rows behind the card, named for the card and the day', async () => {
    asRole('MANAGER');
    openTab('gallons');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await inList('Depot Satu');
    const card = screen.getByText('Galon beredar per depot').closest('div')!.parentElement!;
    fireEvent.click(card.querySelector('button[aria-label="Menu kartu"]') as HTMLElement);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unduh Excel' }));
    await waitFor(() => expect(downloadXlsx).toHaveBeenCalledTimes(1));
    const [name, headers, rows, sheet] = downloadXlsx.mock.calls[0] as [
      string,
      string[],
      unknown[][],
      string,
    ];
    expect(name).toMatch(/^galon-beredar-per-depot-\d{4}-\d{2}-\d{2}\.xlsx$/);
    expect(headers).toContain('Depot');
    expect(rows[0]?.[headers.indexOf('Depot')]).toBe('Depot Satu');
    expect(rows.flat()).not.toContain('d1');
    expect(sheet).toBe('Galon beredar per depot');
  });

  it('says so when the workbook cannot be made', async () => {
    downloadXlsx.mockRejectedValueOnce(new Error('exceljs failed to load'));
    asRole('MANAGER');
    openTab('gallons');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await inList('Depot Satu');
    const card = screen.getByText('Galon beredar per depot').closest('div')!.parentElement!;
    fireEvent.click(card.querySelector('button[aria-label="Menu kartu"]') as HTMLElement);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unduh Excel' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/gagal dibuat/);
  });
});

describe('the links to the fuller screens', () => {
  it('sends human resources to its own page and a franchise owner to the franchise overview', async () => {
    asRole('HR');
    renderPage();
    expect(
      (await screen.findByRole('link', { name: 'Buka halaman SDM lengkap' })).getAttribute('href'),
    ).toBe('/hr');
    cleanup();
    asRole('FRANCHISE_OWNER');
    renderPage();
    expect(
      (await screen.findByRole('link', { name: 'Buka ringkasan waralaba lengkap' })).getAttribute(
        'href',
      ),
    ).toBe('/dashboard/franchise');
  });

  it('offers no such link to a role that has the whole dashboard', async () => {
    asRole('MANAGER');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText('Tingkat churn pelanggan');
    expect(screen.queryByRole('link', { name: /Buka/ })).toBeNull();
  });
});

describe('demand per product', () => {
  it('ranks products by forecast demand with the suggested order, a dash when none is needed', async () => {
    asRole('MANAGER');
    openTab('stock');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    const row = (await screen.findByText('Galon isi ulang 19L')).closest('tr')!;
    expect(row.textContent).toContain('42,5 galon');
    expect(row.textContent).toContain('610');
    expect(row.textContent).toContain('120');
    expect(
      screen.getByText('Tutup galon', { selector: 'th' }).closest('tr')!.textContent,
    ).toContain('—');
  });
});

describe('the cash book and closing the books', () => {
  it('sums the window’s cash in and out, and reads the close state of today, yesterday and the month', async () => {
    asRole('MANAGER');
    openTab('cash');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText(/1\.500\.000/)).toBeTruthy();
    expect(screen.getByText(/400\.000/)).toBeTruthy();
    // Today is closed, with two entries that arrived after.
    const today = (await screen.findByText(/Hari ini: ditutup/)).textContent ?? '';
    expect(today).toContain('2 catatan masuk setelah ditutup');
    // Yesterday was closed and reopened: open again, not "closed".
    expect(screen.getByText(/Kemarin: belum ditutup/)).toBeTruthy();
    expect(screen.getByText(/Bulan ini: belum ditutup, 3 hari belum ditutup/)).toBeTruthy();
  });

  it('asks the cash book for the whole window, its upper bound inclusive', async () => {
    asRole('MANAGER');
    openTab('cash');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText(/1\.500\.000/);
    const q = new URL(
      String(get.mock.calls.find((c) => String(c[0]).includes('/depots/api/v1/cashbook'))?.[0]),
      'http://x',
    ).searchParams;
    expect(q.get('from')).toBe(THIS_MONTH_FROM);
    // The window is exclusive of its end and the book inclusive: one millisecond earlier.
    expect(q.get('to')).toMatch(/T16:59:59\.999Z$/);
  });

  it('shows dashes, not zero, when the book cannot be read', async () => {
    asRole('MANAGER');
    openTab('cash');
    serve({
      '/depots/api/v1/cashbook': () => {
        throw new ApiError(500, 'down');
      },
    });
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText('Kas masuk')).toBeTruthy();
    await waitFor(() =>
      expect(document.body.textContent).toMatch(/gagal dimuat|Gagal memuat|belum bisa dimuat/i),
    );
    const inCard = screen.getByText('Kas masuk').parentElement?.parentElement;
    expect(inCard?.textContent).not.toMatch(/Rp\s?0/);
  });
});

describe('the couriers’ load and waiting deposits', () => {
  it('counts the deliveries each courier still holds, busiest first, and never draws the address', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    const first = (await screen.findAllByText('Agus Kurir'))
      .map((e) => e.closest('li'))
      .find(Boolean)!;
    expect(first.textContent).toContain('2 pengiriman');
    expect(document.body.textContent).not.toContain('rahasia');
    expect(requested('statuses=ASSIGNED%2CPICKED_UP%2CON_DELIVERY')).toBe(true);
  });

  it('counts the deposits waiting and the disputed ones, and says what it cannot see', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    const waiting = (await screen.findByText('Setoran menunggu verifikasi')).parentElement
      ?.parentElement;
    await waitFor(() => expect(waiting?.textContent).toContain('2'));
    expect(waiting?.textContent).toContain('200.000');
    const disputed = screen.getByText('Setoran disengketakan').parentElement?.parentElement;
    await waitFor(() => expect(disputed?.textContent).toContain('1'));
  });
});

describe('open incidents in the needs-doing strip', () => {
  it('counts the unresolved incidents of the one depot in view, and flags the severe ones', async () => {
    asRole('MANAGER');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    const row = (await screen.findByText('Insiden terbuka', { selector: 'p, span, div' })).closest(
      'div',
    )!;
    await waitFor(() => expect(row.parentElement?.textContent).toContain('1 di antaranya berat'));
    expect(screen.queryByText('Tidak ada yang perlu ditindak sekarang.')).toBeNull();
  });

  it('does not call it all clear when the incident list could not be read', async () => {
    asRole('MANAGER');
    serve({
      '/dashboard/network': () => ({
        depots: [
          { depotId: 'd1', name: 'Depot Satu', revenue: 1, orderCount: 1, lowStockCount: 0 },
        ],
        sources: {},
      }),
      '/approvals/api/v1/approvals/counts': () => ({ total: 0, byType: {} }),
      '/incidents/api/v1/incidents': () => {
        throw new ApiError(500, 'down');
      },
      '/reports/status-summary': () => ({
        from: null,
        to: null,
        window: { cancelRate: 0, orders: 0, walkIn: 0, app: 0, completed: 0 },
        live: { inProgress: 0, unrouted: 0, byStatus: {} },
      }),
    });
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText('Perlu tindakan');
    await waitFor(() => expect(requested('/incidents/api/v1/incidents')).toBe(true));
    await screen.findByText('Pesanan belum dapat kurir');
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByText('Tidak ada yang perlu ditindak sekarang.')).toBeNull();
  });
});

describe('delivered COD not yet deposited', () => {
  it('shows the amount per courier with how long the oldest has waited, and says what it leaves out', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText(/180\.000 dari 3 pengiriman/)).toBeTruthy();
    // 2026-10-10 to the pinned "now" of 2026-10-15 is 5 days.
    const row = (await screen.findAllByText('Agus Kurir'))
      .map((e) => e.closest('li'))
      .find((li) => li?.textContent?.includes('tertua'))!;
    expect(row.textContent).toContain('140.000');
    expect(row.textContent).toContain('tertua 5 hari');
    expect(screen.getByText(/sudah dikembalikan kurir di tempat tidak ikut/)).toBeTruthy();
  });

  it('asks the server for the depot in view only', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    await screen.findByText(/dari 3 pengiriman/);
    expect(requested('/deliveries/api/v1/settlements/unsettled?depotId=d1')).toBe(true);
  });
});

describe('failed deliveries and why', () => {
  it('counts the failures inside the period and groups the same reason typed two ways', async () => {
    asRole('MANAGER');
    openTab('couriers');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText('4 pengiriman gagal')).toBeTruthy();
    const top = screen.getByText('Pelanggan tidak di tempat').closest('li')!;
    expect(top.textContent).toContain('2');
    expect(screen.getByText('Tanpa alasan tercatat').closest('li')!.textContent).toContain('1');
    expect(document.body.textContent).not.toContain('rahasia');
  });

  it('buckets coded failures by code, whatever the courier wrote, and leaves legacy text rows as they were', async () => {
    asRole('MANAGER');
    openTab('couriers');
    const row = (id: string, reason: string, code?: string) => ({
      id,
      orderId: 'o' + id,
      orderNumber: 'HM-F' + id,
      driverId: 'drv-aaaaaa',
      depotId: 'd1',
      status: 'FAILED',
      destinationAddress: 'x',
      destinationLat: null,
      destinationLng: null,
      lastLat: null,
      lastLng: null,
      lastLocationAt: null,
      assignedAt: '2026-10-12T03:00:00.000Z',
      failedAt: '2026-10-12T03:00:00.000Z',
      failureReason: reason,
      ...(code ? { failureReasonCode: code } : {}),
    });
    serve({
      '/deliveries/api/v1/deliveries?status=FAILED': () => ({
        items: [
          row('1', 'Barang rusak: pecah di jalan', 'GOODS_DAMAGED'),
          row('2', 'Barang rusak: kardus basah', 'GOODS_DAMAGED'),
          row('3', 'Alamat tidak ketemu'),
          row('4', 'Barang rusak'),
        ],
        total: 4,
        page: 1,
        limit: 100,
      }),
    });
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    const bucket = (await screen.findByText('Barang rusak')).closest('li')!;
    // the legacy row whose text is exactly 'Barang rusak' joins the coded bucket
    expect(screen.getAllByText('Barang rusak')).toHaveLength(1);
    expect(bucket.textContent).toContain('3');
    expect(screen.getByText('Alamat tidak ketemu').closest('li')!.textContent).toContain('1');
    expect(document.body.textContent).not.toContain('pecah di jalan');
  });

  it('says only the newest page was read when the list is longer than what it fetched', async () => {
    asRole('MANAGER');
    openTab('couriers');
    serve({
      '/deliveries/api/v1/deliveries?status=FAILED': () => ({
        items: [
          {
            id: 'f1',
            orderId: 'of1',
            orderNumber: 'HM-F1',
            driverId: 'drv-aaaaaa',
            depotId: 'd1',
            status: 'FAILED',
            destinationAddress: 'x',
            destinationLat: null,
            destinationLng: null,
            lastLat: null,
            lastLng: null,
            lastLocationAt: null,
            assignedAt: '2026-10-02T00:00:00.000Z',
            failedAt: '2026-10-02T00:00:00.000Z',
            failureReason: 'Hujan deras',
          },
        ],
        total: 250,
        page: 1,
        limit: 100,
      }),
    });
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText(/Hanya 1 pengiriman gagal terbaru yang dibaca/)).toBeTruthy();
  });

  it('says there were none rather than drawing an empty list', async () => {
    asRole('MANAGER');
    openTab('couriers');
    serve({
      '/deliveries/api/v1/deliveries?status=FAILED': () => ({
        items: [],
        total: 0,
        page: 1,
        limit: 100,
      }),
    });
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText('Tidak ada pengiriman gagal pada periode ini.')).toBeTruthy();
  });
});

describe('a card with no base to compare against', () => {
  it('says so once, not the same sentence for the previous period and again for last year', async () => {
    asRole('HEAD_OFFICE');
    serve({ '/dashboard/executive': () => exec(0, 0) });
    renderPage();
    // The revenue card, once its (zero) number is in.
    const label = (await screen.findAllByText('Omzet')).find((e) => e.tagName === 'P')!;
    const card = label.closest('div')!.parentElement!;
    await waitFor(() => expect(card.textContent).toContain('Belum ada data pembanding'));
    expect(card.textContent).toContain('vs periode lalu dan tahun lalu');
    expect(card.textContent?.match(/Belum ada data pembanding/g)).toHaveLength(1);
  });
});

describe('cash from deliveries handed back', () => {
  const report = (over: Record<string, unknown>) => ({
    since: '2026-09-15T00:00:00.000Z',
    deliveries: 3,
    amountIdr: 180_000,
    failedCashIdr: 0,
    failedCashSource: 'ok',
    couriers: [],
    ...over,
  });

  it('shows how much of the total is cash from failed or rescheduled deliveries, per courier too', async () => {
    asRole('MANAGER');
    openTab('couriers');
    serve({
      '/deliveries/api/v1/settlements/unsettled': () =>
        report({
          failedCashIdr: 60_000,
          couriers: [
            {
              driverId: 'drv-aaaaaa',
              deliveries: 3,
              amountIdr: 180_000,
              failedCashIdr: 60_000,
              oldestDeliveredAt: '2026-10-10T05:00:00.000Z',
            },
          ],
        }),
    });
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(
      await screen.findByText(/Termasuk Rp\s?60\.000 uang tunai dari pengiriman gagal/),
    ).toBeTruthy();
    expect(screen.getByText(/termasuk Rp\s?60\.000 dari pengiriman gagal/)).toBeTruthy();
  });

  it('says the failed-delivery half could not be read, and keeps the card, instead of "nothing held"', async () => {
    asRole('MANAGER');
    openTab('couriers');
    serve({
      '/deliveries/api/v1/settlements/unsettled': () =>
        report({ deliveries: 0, amountIdr: 0, failedCashSource: 'unavailable', couriers: [] }),
    });
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(
      await screen.findByText(
        /belum bisa dibaca dari layanan pembayaran, jadi angka ini hanya COD terkirim/,
      ),
    ).toBeTruthy();
    expect(screen.queryByText('Tidak ada COD terkirim yang belum masuk setoran.')).toBeNull();
  });

  it('says there is nothing held only when both halves were read and are empty', async () => {
    asRole('MANAGER');
    openTab('couriers');
    serve({
      '/deliveries/api/v1/settlements/unsettled': () =>
        report({ deliveries: 0, amountIdr: 0, couriers: [] }),
    });
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(
      await screen.findByText('Tidak ada COD terkirim yang belum masuk setoran.'),
    ).toBeTruthy();
  });
});

describe('the tab strip', () => {
  it('moves between tabs with the arrow keys, Home and End, and keeps one tab stop', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    await screen.findByText(/1\.100\.000/);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.filter((t) => t.getAttribute('tabindex') === '0')).toHaveLength(1);
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' });
    await waitFor(() =>
      expect(screen.getAllByRole('tab')[1]!.getAttribute('aria-selected')).toBe('true'),
    );
    fireEvent.keyDown(screen.getAllByRole('tab')[1]!, { key: 'End' });
    await waitFor(() => {
      const all = screen.getAllByRole('tab');
      expect(all[all.length - 1]!.getAttribute('aria-selected')).toBe('true');
    });
    fireEvent.keyDown(screen.getAllByRole('tab').at(-1)!, { key: 'ArrowRight' });
    await waitFor(() =>
      expect(screen.getAllByRole('tab')[0]!.getAttribute('aria-selected')).toBe('true'),
    );
    fireEvent.keyDown(screen.getAllByRole('tab')[0]!, { key: 'ArrowLeft' });
    await waitFor(() => {
      const all = screen.getAllByRole('tab');
      expect(all[all.length - 1]!.getAttribute('aria-selected')).toBe('true');
    });
    fireEvent.keyDown(screen.getAllByRole('tab').at(-1)!, { key: 'Home' });
    await waitFor(() =>
      expect(screen.getAllByRole('tab')[0]!.getAttribute('aria-selected')).toBe('true'),
    );
    // A key that is not for the strip is left alone.
    fireEvent.keyDown(screen.getAllByRole('tab')[0]!, { key: 'a' });
    expect(screen.getAllByRole('tab')[0]!.getAttribute('aria-selected')).toBe('true');
  });

  it('scrolls the tab in use into view', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    asRole('HEAD_OFFICE');
    renderPage();
    await screen.findByText(/1\.100\.000/);
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('is at least 44px tall to touch', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    await screen.findByText(/1\.100\.000/);
    for (const tab of screen.getAllByRole('tab')) expect(tab.className).toContain('min-h-11');
  });
});

describe('controls a tab does not use', () => {
  it('shows no period or grouping on the risk tab, only the depot', async () => {
    asRole('MANAGER');
    openTab('risk');
    getCached.mockResolvedValue([
      { id: 'd1', name: 'Depot Satu' },
      { id: 'd2', name: 'Depot Dua' },
    ]);
    renderPage();
    await screen.findByText(/Pilih satu depot untuk melihat insiden/);
    expect(screen.queryByRole('button', { name: 'Hari ini' })).toBeNull();
    expect(screen.queryByText('Periode')).toBeNull();
    expect(screen.getByLabelText('Depot')).toBeTruthy();
  });

  it('still shows them on a tab that reads a window', async () => {
    asRole('MANAGER');
    openTab('sales');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByRole('button', { name: 'Hari ini' })).toBeTruthy();
  });
});

describe('the time grid on a phone', () => {
  it('says to swipe, and keeps the day names in view', async () => {
    asRole('MANAGER');
    openTab('time');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    renderPage();
    expect(await screen.findByText('Geser ke samping untuk melihat semua jam.')).toBeTruthy();
    const dayCell = screen.getAllByRole('rowheader').find((e) => e.textContent === 'Sen')!;
    expect(dayCell.className).toContain('sticky');
  });
});

describe('the lead number', () => {
  it('draws revenue larger than its neighbours', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    const value = await screen.findByText(/Rp\s?1\.100\.000/, { selector: 'p' });
    expect(value.className).toContain('text-4xl');
    const orders = (await screen.findAllByText('10', { selector: 'p' }))[0]!;
    expect(orders.className).toContain('text-2xl');
  });
});

describe('a cancelled order in the feed', () => {
  it('reads in the warning colour, a live one does not', async () => {
    asRole('HEAD_OFFICE');
    renderPage();
    const cancelled = (await screen.findByText('HM-20261015-000002')).closest('li')!;
    expect(cancelled.querySelector('p.text-\\[color\\:var\\(--danger\\)\\]')).not.toBeNull();
    const live = screen.getByText('HM-20261015-000001').closest('li')!;
    expect(live.querySelector('p.text-muted')).not.toBeNull();
  });
});

describe('the stock tab', () => {
  // The harness renders the HQ console (`/hq/dashboard`), so the card links to the twin this
  // console owns, and the low filter travels with it (twinFor keeps the query).
  it('links its low-stock card to the low lines, not the whole shelf (PR-1c)', async () => {
    asRole('HEAD_OFFICE');
    openTab('stock');
    getCached.mockResolvedValue([{ id: 'd1', name: 'Depot Satu' }]);
    serve({
      '/inventory/low-stock': () => [
        { id: 'i1', productId: 'p1', label: 'Galon 19L', available: 1, minimumStock: 5, unit: 'galon', hidden: false },
      ],
    });
    renderPage();
    await screen.findAllByText('Stok menipis');
    const hrefs = await waitFor(() => {
      const found = Array.from(document.querySelectorAll('a'))
        .filter((a) => a.textContent === 'Lihat detail')
        .map((a) => a.getAttribute('href'));
      expect(found).toContain('/hq/inventory?low=1');
      return found;
    });
    expect(hrefs).not.toContain('/hq/inventory');
  });
});
