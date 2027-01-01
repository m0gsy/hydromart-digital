// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Owner decision 2026-12-30. The cash book showed the sum of what a shift close posted and what
 * somebody typed, so it knew nothing of courier COD, QRIS, transfers, approved claims or kasbon,
 * and could not say what a depot must hand in. It now shows the day depot-service composes:
 *
 *   Kas bersih               = (Masuk tunai + QRIS/Transfer) - Keluar
 *   Tunai yang harus disetor = Masuk tunai - Keluar
 *
 * A figure the server could not read is a dash, never 0, and a typed note changes no figure.
 */

const { get, post, role, downloadCsv } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  role: { current: 'SUPER_ADMIN' },
  downloadCsv: vi.fn(),
}));

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, get, getCached: get, post, patch: vi.fn(), del: vi.fn() } };
});
vi.mock('@/lib/csv', async () => {
  const actual = await vi.importActual<typeof import('@/lib/csv')>('@/lib/csv');
  return { ...actual, downloadCsv };
});
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: role.current }, ready: true, signOut: vi.fn() }),
}));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({ t: (k: string) => k, locale: 'id', setLocale: vi.fn() }),
  translate: (k: string) => k,
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({
    depots: [{ id: 'd1', name: 'Depot Satu', code: 'D1' }],
    selected: { id: 'd1', name: 'Depot Satu', code: 'D1' },
    selectedId: 'd1',
    scopedId: 'd1',
    ready: true,
  }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/confirm', () => ({
  useConfirm: () => ({ confirm: vi.fn().mockResolvedValue(true), askReason: vi.fn() }),
}));
vi.mock('@/lib/use-custom-roles', () => ({
  useCustomRoles: () => [],
  useDisabledRoles: () => new Set<string>(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/cashbook',
  useSearchParams: () => new URLSearchParams(),
}));

import CashbookPage from '@/app/dashboard/cashbook/page';
import DriverExpensesPage from '@/app/driver/expenses/page';
import { formatIDR } from '@/lib/format';
import type { CashDay, CashbookEntry } from '@/lib/types';
import { useWibDay } from '@/lib/use-wib-day';
import { todayWib } from '@/lib/wib';

const DAY_URL = '/depots/api/v1/cashbook/day';
const LIST_URL = '/depots/api/v1/cashbook?';

/** Cash 453.000 (counter 433.000 + COD 20.000), QRIS 72.000, out 100.000. */
const FULL: CashDay = {
  depotId: 'd1',
  date: '2026-12-30',
  cashIn: { totalIdr: 453_000, counterIdr: 433_000, deliveryIdr: 20_000, count: 31 },
  nonCash: { totalIdr: 72_000, qrisIdr: 72_000, transferIdr: 0, otherIdr: 0, count: 4 },
  out: {
    totalIdr: 100_000,
    fuelIdr: 30_000,
    kasbonIdr: 50_000,
    otherIdr: 20_000,
    items: [
      { kind: 'FUEL', id: 'c-1', label: 'Bensin shift pagi', amountIdr: 30_000, at: '2026-12-30T02:00:00.000Z' },
      { kind: 'KASBON', id: 'k-1', label: 'Budi', amountIdr: 50_000, at: '2026-12-30T04:00:00.000Z' },
      { kind: 'OTHER', id: 'c-2', label: 'Tambal ban', amountIdr: 20_000, at: '2026-12-30T05:00:00.000Z' },
    ],
  },
  netIdr: 425_000,
  cashToDepositIdr: 353_000,
};

const entry = (over: Partial<CashbookEntry>): CashbookEntry => ({
  id: 'e1',
  depotId: 'd1',
  direction: 'OUT',
  category: 'Belanja',
  label: 'Beli sabun',
  amountIdr: 15_000,
  occurredAt: '2026-12-30T03:00:00.000Z',
  sourceRef: null,
  reversesId: null,
  reversalReason: null,
  actorId: 'u1',
  createdAt: '2026-12-30T03:00:00.000Z',
  ...over,
});

function serve(day: CashDay | (() => CashDay), entries: CashbookEntry[] = []) {
  get.mockImplementation(async (url: string) => {
    if (url.startsWith(DAY_URL)) return typeof day === 'function' ? day() : day;
    if (url.startsWith(LIST_URL)) return { entries, summary: { inIdr: 0, outIdr: 0, netIdr: 0 } };
    if (url.includes('expense-limit')) return { autoApproveMaxIdr: 0 };
    if (url.includes('liabilit')) return [];
    return { items: [], total: 0, page: 1, limit: 50 };
  });
}

const dayCalls = () =>
  get.mock.calls
    .map((c) => String(c[0]))
    .filter((u) => u.startsWith(DAY_URL))
    .map((u) => new URL(u, 'http://x').searchParams);

/** The card a figure sits in, found by its label. */
const card = (labelKey: string): HTMLElement =>
  screen.getByText(labelKey).parentElement as HTMLElement;

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  downloadCsv.mockReset();
  role.current = 'SUPER_ADMIN';
});

describe('the cash book shows the day depot-service composed', () => {
  it('asks for this depot and the WIB day on screen', async () => {
    serve(FULL);
    render(<CashbookPage />);
    await waitFor(() => expect(dayCalls()).toHaveLength(1));
    expect(dayCalls()[0]!.get('depotId')).toBe('d1');
    expect(dayCalls()[0]!.get('date')).toBe(todayWib());
    // Asks for courier ongkir too: it is cash out of the till like an approved bon.
    expect(dayCalls()[0]!.get('fees')).toBe('1');

    fireEvent.change(screen.getByLabelText('opsFix.cashbook.day'), { target: { value: '2026-11-01' } });
    await waitFor(() => expect(dayCalls()).toHaveLength(2));
    expect(dayCalls()[1]!.get('date')).toBe('2026-11-01');
  });

  it('draws cash in, non-cash in, approved out, the net and the cash to hand in', async () => {
    serve(FULL);
    render(<CashbookPage />);
    await screen.findByText('opsFix.cashbook.cashIn');

    expect(card('opsFix.cashbook.cashIn').textContent).toContain(`+${formatIDR(453_000)}`);
    expect(card('opsFix.cashbook.cashIn').textContent).toContain(`opsFix.cashbook.counter ${formatIDR(433_000)}`);
    expect(card('opsFix.cashbook.cashIn').textContent).toContain(`opsFix.cashbook.cod ${formatIDR(20_000)}`);

    expect(card('opsFix.cashbook.nonCash').textContent).toContain(`+${formatIDR(72_000)}`);
    expect(card('opsFix.cashbook.nonCash').textContent).toContain(`opsFix.cashbook.qris ${formatIDR(72_000)}`);
    // E-wallet and virtual account get a line only when a depot took any.
    expect(card('opsFix.cashbook.nonCash').textContent).not.toContain('opsFix.cashbook.otherMethods');

    expect(card('opsFix.cashbook.outApproved').textContent).toContain(`−${formatIDR(100_000)}`);
    expect(card('opsFix.cashbook.outApproved').textContent).toContain(`opsFix.cashbook.fuel ${formatIDR(30_000)}`);
    expect(card('opsFix.cashbook.outApproved').textContent).toContain(`opsFix.cashbook.kasbon ${formatIDR(50_000)}`);
    expect(card('opsFix.cashbook.outApproved').textContent).toContain(`opsFix.cashbook.otherOut ${formatIDR(20_000)}`);
    // No ongkir figure in the answer (a server from before the flag): no ongkir line either.
    expect(card('opsFix.cashbook.outApproved').textContent).not.toContain('opsFix.cashbook.courierFee');

    // Kas bersih = (453.000 + 72.000) - 100.000; cash to hand in = 453.000 - 100.000.
    expect(card('opsFix.cashbook.net').textContent).toContain(formatIDR(425_000));
    expect(screen.getByTestId('cash-to-deposit').textContent).toContain(formatIDR(353_000));
    // Nothing was unreadable, so nothing asks for another try.
    expect(screen.queryByText('opsFix.cashbook.unread')).toBeNull();
  });

  it('shows e-wallet and virtual account once a depot takes any', async () => {
    serve({ ...FULL, nonCash: { totalIdr: 87_000, qrisIdr: 72_000, transferIdr: 5_000, otherIdr: 10_000, count: 6 } });
    render(<CashbookPage />);
    await screen.findByText('opsFix.cashbook.nonCash');
    expect(card('opsFix.cashbook.nonCash').textContent).toContain(`opsFix.cashbook.transfer ${formatIDR(5_000)}`);
    expect(card('opsFix.cashbook.nonCash').textContent).toContain(
      `opsFix.cashbook.otherMethods ${formatIDR(10_000)}`,
    );
  });

  it('links the sales figures to the reconciliation of the same day, and "out" to its detail', async () => {
    serve(FULL);
    render(<CashbookPage />);
    await screen.findByText('opsFix.cashbook.cashIn');
    const recon = `/dashboard/payment-recon?day=${todayWib()}`;
    expect(card('opsFix.cashbook.cashIn').closest('a')?.getAttribute('href')).toBe(recon);
    expect(card('opsFix.cashbook.nonCash').closest('a')?.getAttribute('href')).toBe(recon);
    expect(card('opsFix.cashbook.outApproved').closest('a')?.getAttribute('href')).toBe('#rincian-keluar');
    expect(card('opsFix.cashbook.net').closest('a')).toBeNull();
  });

  it('lists what went out, one row per approval, oldest first', async () => {
    serve(FULL);
    render(<CashbookPage />);
    const detail = (await screen.findByText('opsFix.cashbook.outDetail')).closest('section') as HTMLElement;
    const rows = within(detail).getAllByRole('listitem');
    expect(rows.map((r) => r.querySelector('p')?.textContent)).toEqual(['Bensin shift pagi', 'Budi', 'Tambal ban']);
    expect(rows[0]!.textContent).toContain('opsFix.cashbook.fuel');
    expect(rows[0]!.textContent).toContain(`−${formatIDR(30_000)}`);
    expect(rows[1]!.textContent).toContain('opsFix.cashbook.kasbon');
    expect(rows[2]!.textContent).toContain('opsFix.cashbook.otherOut');
  });

  /*
   * Owner decision 2026-12-30: courier ongkir is paid in cash from the till every night, so it
   * lowers the cash to hand in like an approved bon. The server already put it in the totals;
   * the screen names it and lists one row per courier, with a dash where an approval has a time.
   */
  it('shows courier ongkir as its own line and rows, inside the totals the server sent', async () => {
    serve({
      ...FULL,
      out: {
        ...FULL.out!,
        totalIdr: 132_000,
        ongkirIdr: 32_000,
        items: [
          ...FULL.out!.items,
          { kind: 'ONGKIR', id: 'courier-1', label: 'Rudi', amountIdr: 32_000, at: null },
        ],
      },
      netIdr: 393_000,
      cashToDepositIdr: 321_000,
    });
    render(<CashbookPage />);
    await screen.findByText('opsFix.cashbook.cashIn');
    expect(card('opsFix.cashbook.outApproved').textContent).toContain(`−${formatIDR(132_000)}`);
    expect(card('opsFix.cashbook.outApproved').textContent).toContain(
      `opsFix.cashbook.courierFee ${formatIDR(32_000)}`,
    );
    // Shown as sent, never subtracted a second time here.
    expect(card('opsFix.cashbook.net').textContent).toContain(formatIDR(393_000));
    expect(screen.getByTestId('cash-to-deposit').textContent).toContain(formatIDR(321_000));

    const detail = screen.getByText('opsFix.cashbook.outDetail').closest('section') as HTMLElement;
    const row = within(detail).getAllByRole('listitem').at(-1)!;
    expect(row.querySelector('p')?.textContent).toBe('Rudi');
    expect(row.textContent).toContain('— · opsFix.cashbook.courierFee');
    expect(row.textContent).toContain(`−${formatIDR(32_000)}`);

    fireEvent.click(screen.getByRole('button', { name: 'CSV' }));
    const csv = downloadCsv.mock.calls[0]![1] as string;
    const line = csv.split(/\r?\n/).find((l) => l.includes('Rudi')) ?? '';
    expect(line).toContain('opsFix.cashbook.courierFee');
    expect(line).toContain('32000');
  });

  it('says so when nothing was approved on the day', async () => {
    serve({ ...FULL, out: { totalIdr: 0, fuelIdr: 0, kasbonIdr: 0, otherIdr: 0, items: [] } });
    render(<CashbookPage />);
    expect(await screen.findByText('opsFix.cashbook.outEmpty')).toBeTruthy();
  });
});

describe('the doors to the approval screens follow the reader', () => {
  it('a manager, who decides claims and kasbon, gets both', async () => {
    role.current = 'MANAGER';
    serve(FULL);
    render(<CashbookPage />);
    expect((await screen.findByText('opsFix.cashbook.seeClaims')).getAttribute('href')).toBe(
      '/dashboard/expense-claims',
    );
    expect(screen.getByText('opsFix.cashbook.seeKasbon').getAttribute('href')).toBe('/hr/loans/requests');
  });

  // The day is closed on the Closing screen. Whoever may close a day is sent there, for the
  // depot and day this book shows; a reader who may not is still sent to the daily report.
  it('points whoever may close a day at Closing, for this depot and day', async () => {
    role.current = 'MANAGER';
    serve(FULL);
    render(<CashbookPage />);
    await screen.findByText('opsFix.cashbook.outDetail');
    expect(screen.getByText('closing.title').getAttribute('href')).toBe(
      `/dashboard/closing?depot=d1&day=${todayWib()}`,
    );
    expect(screen.getByText(/opsFix\.cashbook\.closeBookAt/)).toBeTruthy();
  });

  // A supervisor or Finance reads the book and may not close a day. The old pointer sent them to
  // the daily report, which refuses them: they get no pointer rather than a door that is shut.
  it('gives a reader who may not close a day no pointer at all', async () => {
    role.current = 'SUPERVISOR';
    serve(FULL);
    render(<CashbookPage />);
    await screen.findByText('opsFix.cashbook.outDetail');
    expect(screen.queryByText('closing.title')).toBeNull();
    expect(screen.queryByText(/opsFix\.cashbook\.closeBookAt/)).toBeNull();
    expect(document.querySelector('a[href="/dashboard/reports"]')).toBeNull();
  });

  it('a supervisor, who reads the cash book but decides neither, gets none', async () => {
    role.current = 'SUPERVISOR';
    serve(FULL);
    render(<CashbookPage />);
    await screen.findByText('opsFix.cashbook.outDetail');
    expect(screen.queryByText('opsFix.cashbook.seeClaims')).toBeNull();
    expect(screen.queryByText('opsFix.cashbook.seeKasbon')).toBeNull();
  });
});

describe('a figure the server could not read', () => {
  it('is a dash, never 0, with every total that needs it, and offers another try', async () => {
    let answers = 0;
    serve(() => {
      answers += 1;
      return answers === 1
        ? { ...FULL, cashIn: null, nonCash: null, netIdr: null, cashToDepositIdr: null }
        : FULL;
    });
    render(<CashbookPage />);
    await screen.findByText('opsFix.cashbook.cashIn');

    expect(card('opsFix.cashbook.cashIn').textContent).toContain('—');
    expect(card('opsFix.cashbook.cashIn').textContent).not.toContain('Rp');
    expect(card('opsFix.cashbook.nonCash').textContent).not.toContain('Rp');
    expect(card('opsFix.cashbook.net').textContent).not.toContain('Rp');
    expect(screen.getByTestId('cash-to-deposit').textContent).toContain('—');
    expect(screen.getByTestId('cash-to-deposit').textContent).not.toContain('Rp');
    // What went out was read, and is still shown.
    expect(card('opsFix.cashbook.outApproved').textContent).toContain(`−${formatIDR(100_000)}`);

    expect(screen.getByRole('status').textContent).toContain('opsFix.cashbook.unread');
    fireEvent.click(screen.getByRole('button', { name: 'opsFix.cashbook.retry' }));
    await waitFor(() => expect(screen.getByTestId('cash-to-deposit').textContent).toContain(formatIDR(353_000)));
    expect(screen.queryByText('opsFix.cashbook.unread')).toBeNull();
  });

  it('an unread "out" leaves its detail a dash, not "nothing was approved"', async () => {
    serve({ ...FULL, out: null, netIdr: null, cashToDepositIdr: null });
    render(<CashbookPage />);
    await screen.findByText('opsFix.cashbook.outDetail');
    expect(card('opsFix.cashbook.outApproved').textContent).not.toContain('Rp');
    expect(screen.queryByText('opsFix.cashbook.outEmpty')).toBeNull();
    // Cash in was read, and is still shown.
    expect(card('opsFix.cashbook.cashIn').textContent).toContain(`+${formatIDR(453_000)}`);
  });

  it('a day that cannot be read at all is an error with a retry, and the notes stay usable', async () => {
    get.mockImplementation(async (url: string) => {
      if (url.startsWith(DAY_URL)) throw new Error('boom');
      if (url.startsWith(LIST_URL)) return { entries: [entry({})], summary: { inIdr: 0, outIdr: 0, netIdr: 0 } };
      return [];
    });
    render(<CashbookPage />);
    expect(await screen.findByText('Beli sabun')).toBeTruthy();
    expect(screen.queryByTestId('cash-to-deposit')).toBeNull();
    expect(screen.queryByText('opsFix.cashbook.cashIn')).toBeNull();
    expect(screen.getByText('opsFix.cashbook.notes')).toBeTruthy();
  });
});

describe('typed notes', () => {
  it('are listed apart and change no figure', async () => {
    serve(FULL, [entry({ id: 'e1', direction: 'OUT', label: 'Beli sabun', amountIdr: 15_000 })]);
    render(<CashbookPage />);
    expect(await screen.findByText('Beli sabun')).toBeTruthy();
    expect(screen.getByText('opsFix.cashbook.notes')).toBeTruthy();
    expect(screen.getByText('opsFix.cashbook.notesHint')).toBeTruthy();
    // The Rp 15.000 somebody typed is in neither figure.
    expect(card('opsFix.cashbook.outApproved').textContent).toContain(`−${formatIDR(100_000)}`);
    expect(screen.getByTestId('cash-to-deposit').textContent).toContain(formatIDR(353_000));
  });

  it("leave out the counter cash a shift close posted: it is already in cash in", async () => {
    serve(FULL, [
      entry({ id: 's1', direction: 'IN', category: 'KONTER', label: 'Tunai konter — shift Ani', sourceRef: 'shift:abc' }),
      entry({ id: 's2', direction: 'OUT', category: 'KONTER', label: 'Koreksi: Tunai konter — shift Ani', sourceRef: 'shift:abc', reversesId: 's1' }),
    ]);
    render(<CashbookPage />);
    expect(await screen.findByText('opsFix.cashbook.notesEmpty')).toBeTruthy();
    expect(screen.queryByText(/Tunai konter/)).toBeNull();
  });
});

describe('the day as a file', () => {
  it('writes the figures, what went out and the notes, and an unread figure as words', async () => {
    serve({ ...FULL, nonCash: null, netIdr: null }, [entry({})]);
    render(<CashbookPage />);
    await screen.findByText('Beli sabun');
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }));

    expect(downloadCsv).toHaveBeenCalledTimes(1);
    const [name, csv] = downloadCsv.mock.calls[0] as [string, string];
    expect(name).toBe(`buku-kas-${todayWib()}.csv`);
    const lines = csv.split(/\r?\n/);
    const line = (needle: string) => lines.find((l) => l.includes(needle)) ?? '';
    expect(lines[0]).toContain('opsFix.cashbook.xSection');
    expect(line('opsFix.cashbook.cashIn')).toContain('453000');
    // An unread figure is words, so a SUM over the column cannot take it for 0.
    expect(line('opsFix.cashbook.nonCash')).toContain('opsFix.cashbook.xUnread');
    expect(line('opsFix.cashbook.outApproved')).toContain('100000');
    expect(line('opsFix.cashbook.net,')).toContain('opsFix.cashbook.xUnread');
    expect(line('opsFix.cashbook.toDeposit')).toContain('353000');
    expect(line('Bensin shift pagi')).toContain('30000');
    expect(line('Bensin shift pagi')).toContain('opsFix.cashbook.fuel');
    expect(line('Budi')).toContain('50000');
    expect(line('Beli sabun')).toContain('opsFix.cashbook.notes');
    expect(line('Beli sabun')).toContain('15000');
  });
});

describe('useWibDay opens on a named day', () => {
  it('takes a pickable day, and ignores today, the future and nonsense', () => {
    expect(renderHook(() => useWibDay(true, '2026-11-01')).result.current.day).toBe('2026-11-01');
    expect(renderHook(() => useWibDay(true, '2026-11-01')).result.current.isToday).toBe(false);
    // Today keeps rolling over at WIB midnight rather than being pinned to this date.
    expect(renderHook(() => useWibDay(true, todayWib())).result.current.isToday).toBe(true);
    for (const bad of ['2999-01-01', 'kemarin', '2019-12-31', '', null, undefined]) {
      expect(renderHook(() => useWibDay(true, bad)).result.current.day).toBe(todayWib());
    }
  });

  /*
   * On a move inside the app the address changes after the new screen's first render, so the
   * linked day arrives one render late. Read once, the screen would open on today.
   */
  it('follows a linked day that arrives a render late, and one that changes', () => {
    const hook = renderHook(({ linked }: { linked: string }) => useWibDay(true, linked), {
      initialProps: { linked: '' },
    });
    expect(hook.result.current.day).toBe(todayWib());
    hook.rerender({ linked: '2026-11-01' });
    expect(hook.result.current.day).toBe('2026-11-01');
    hook.rerender({ linked: '2026-11-03' });
    expect(hook.result.current.day).toBe('2026-11-03');
    // A link that names today goes back to the rolling today.
    hook.rerender({ linked: todayWib() });
    expect(hook.result.current.isToday).toBe(true);
    // Nonsense in the address leaves the day where it is.
    hook.rerender({ linked: '2026-11-05' });
    hook.rerender({ linked: 'kemarin' });
    expect(hook.result.current.day).toBe('2026-11-05');
  });

  it('keeps the day the reader picks on the screen, although the link still names another', () => {
    const hook = renderHook(({ linked }: { linked: string }) => useWibDay(true, linked), {
      initialProps: { linked: '2026-11-01' },
    });
    act(() =>
      hook.result.current.inputProps.onChange({
        target: { value: '2026-11-02' },
      } as React.ChangeEvent<HTMLInputElement>),
    );
    expect(hook.result.current.day).toBe('2026-11-02');
    // Another render with the same link does not pull the screen back to it.
    hook.rerender({ linked: '2026-11-01' });
    expect(hook.result.current.day).toBe('2026-11-02');
  });
});

describe('the courier is told how a claim is paid', () => {
  it('every claim waits for approval and is paid in cash at the depot, when nothing is automatic', async () => {
    serve(FULL);
    render(<DriverExpensesPage />);
    expect(await screen.findByText('hrFix.expenses.needsApproval')).toBeTruthy();
    expect(screen.getByText('hrFix.expenses.receiptHint')).toBeTruthy();
    expect(screen.queryByText('hrFix.expenses.autoApprove')).toBeNull();
  });

  it('keeps the automatic line where head office has set a limit above 0', async () => {
    get.mockImplementation(async (url: string) =>
      url.includes('expense-limit') ? { autoApproveMaxIdr: 50_000 } : { items: [], total: 0, page: 1, limit: 50 },
    );
    render(<DriverExpensesPage />);
    expect(await screen.findByText('hrFix.expenses.autoApprove')).toBeTruthy();
    expect(screen.queryByText('hrFix.expenses.needsApproval')).toBeNull();
  });

  // Owner decision 2027-01-02.
  it('cannot be sent until a photo of the receipt is attached', async () => {
    serve(FULL);
    render(<DriverExpensesPage />);
    const send = (await screen.findByText('hrFix.expenses.submitClaim')).closest('button')!;
    fireEvent.change(document.getElementById('amount')!, { target: { value: '25000' } });
    fireEvent.change(document.getElementById('desc')!, { target: { value: 'Bensin' } });
    expect(send.disabled).toBe(true);
    const photo = new File(['x'], 'struk.jpg', { type: 'image/jpeg' });
    fireEvent.change(document.getElementById('receipt')!, { target: { files: [photo] } });
    expect(send.disabled).toBe(false);
  });
});
