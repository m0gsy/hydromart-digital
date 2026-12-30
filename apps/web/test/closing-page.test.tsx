// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, getBlob, downloadBlob, openExternal, confirm, recordBrowserExport, role, depot } = vi.hoisted(() => ({
  recordBrowserExport: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  getBlob: vi.fn(),
  downloadBlob: vi.fn(),
  openExternal: vi.fn(),
  confirm: vi.fn(),
  role: { current: 'KEPALA_DEPOT' },
  depot: { current: 'd1' as string | null },
}));

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, getBlob, api: { ...actual.api, get, post } };
});
vi.mock('@/lib/csv', async () => {
  const actual = await vi.importActual<typeof import('@/lib/csv')>('@/lib/csv');
  return { ...actual, downloadBlob };
});
vi.mock('@/lib/export-log', () => ({ recordBrowserExport }));
vi.mock('@/lib/platform', async () => {
  const actual = await vi.importActual<typeof import('@/lib/platform')>('@/lib/platform');
  return { ...actual, openExternal };
});
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: role.current }, ready: true, signOut: vi.fn() }),
}));
vi.mock('@/lib/locale-context', async () => {
  const actual = await vi.importActual<typeof import('@/lib/locale-context')>('@/lib/locale-context');
  return { ...actual, useT: () => ({ t: actual.translate, locale: 'id', setLocale: vi.fn() }) };
});
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({ depots: [{ id: 'd1', name: 'Depot Contoh' }], scopedId: depot.current, ready: true }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/confirm', () => ({ useConfirm: () => ({ confirm, askReason: vi.fn() }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/closing',
  useSearchParams: () => new URLSearchParams(),
}));

import ClosingPage from '@/app/dashboard/closing/page';
import { ApiError } from '@/lib/api';
import { canOpenRoute } from '@/lib/route-access';
import type { ClosingReport, ClosingView } from '@/lib/types';
import { todayWib } from '@/lib/wib';

import { closingReport, openReport, unreadReport } from './fixtures/closing-report';

const serve = (report: ClosingReport, close: ClosingView['close'] = null) =>
  get.mockResolvedValue({ frozen: close !== null, close, report: { ...report, date: todayWib() } });

const open = async (report: ClosingReport = openReport()) => {
  serve(report);
  render(<ClosingPage />);
  await screen.findByRole('heading', { name: 'Tutup hari' });
};

const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => screen.getByRole('button', { name: 'Tutup hari' }) as HTMLButtonElement;
const section = (name: string) => screen.getByRole('region', { name });

beforeEach(() => {
  for (const fn of [get, post, getBlob, downloadBlob, openExternal, confirm, recordBrowserExport]) fn.mockReset();
  confirm.mockResolvedValue(true);
  post.mockResolvedValue({});
  role.current = 'KEPALA_DEPOT';
  depot.current = 'd1';
});

describe('the closing screen', () => {
  it('asks for the report of this depot and today, and draws the form and the twelve sections', async () => {
    await open();
    expect(get).toHaveBeenCalledWith(
      `/depots/api/v1/depots/d1/daily-close/report?businessDate=${todayWib()}`,
      true,
    );
    expect(screen.getByText('Belum ditutup')).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Tutup hari',
      '1. Ringkasan',
      '2. Meter air',
      '3. Penjualan per jenis',
      '4. Tiap nota',
      '5. Per kasir',
      '6. Per kurir',
      '7. Uang masuk',
      '8. Uang keluar',
      '9. Setoran',
      '10. Galon kosong',
      '11. Stok',
      '12. Perlu dilihat',
    ]);
    expect(within(section('1. Ringkasan')).getByText('Rp475.000')).toBeTruthy();
    // A voided nota is labelled and says why, in the table and in the phone list.
    const notas = within(section('4. Tiap nota'));
    expect(notas.getAllByText('Void')).toHaveLength(1);
    expect(notas.getAllByText('Alasan: salah ketik')).toHaveLength(2);
    expect(notas.getAllByText('4 (1 gratis)')).toHaveLength(1);
    /*
     * On a phone a nota is two lines, not a card of eight labelled cells: what it is and its
     * total, then the rest in one quiet line. A day has dozens of them, and the cards made the
     * page seventeen screens long.
     */
    const row = (title: string) => notas.getByText(title).closest('li') as HTMLElement;
    const sale = row('07:24 · N-001');
    expect(within(sale).getByText('Rp36.000')).toBeTruthy();
    const words = (li: HTMLElement) => li.querySelector('p')?.textContent?.replace(/\s+/g, ' ').trim();
    expect(words(sale)).toBe('Pembeli Satu · Kasir · 4 (1 gratis) galon · Tunai · Kasir Contoh');
    // Each part is one piece that wraps whole, with its separator behind it.
    expect(Array.from(sale.querySelectorAll('p span.inline-block')).map((s) => s.textContent)).toEqual([
      'Pembeli Satu ·',
      'Kasir ·',
      '4 (1 gratis) galon ·',
      'Tunai ·',
      'Kasir Contoh',
    ]);
    expect(within(sale).queryAllByRole('term')).toHaveLength(0);
    const voided = row('08:00 · N-002');
    // Number and total are struck; the line that says "Void" is not, and the reason follows it.
    expect(within(voided).getByText('08:00 · N-002').className).toContain('line-through');
    expect(within(voided).getByText('Rp8.000').className).toContain('line-through');
    // No column heading on this line, so payment says what it is: not a bare "Belum".
    expect(words(voided)).toBe('Pembeli Dua · Void · 1 galon · Belum bayar · Kasir Contoh');
    expect(notas.getAllByText('Belum')).toHaveLength(1); // the table's own cell, under its "Bayar" heading
    expect(voided.querySelector('p')?.className).not.toContain('line-through');
    expect(voided.querySelectorAll('p .line-through')).toHaveLength(0);
    expect(within(voided).getByText('Alasan: salah ketik')).toBeTruthy();
    // An opening count from an older night is shown with its day.
    expect(within(section('11. Stok')).getAllByText('Galon kosong (awal 24/12)')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Isi meter air' }).getAttribute('href')).toBe(
      '/dashboard/meter?depot=d1',
    );
  });

  it('shows the difference as the cash is typed and asks for a reason before it can close', async () => {
    await open();
    expect(submit().disabled).toBe(true);
    expect(screen.getByText('Isi uang yang disetor.')).toBeTruthy();

    // Indonesians write the thousands with a dot: 322.000 is not 322.
    type('Uang yang disetor', '322.000');
    const form = within(screen.getByRole('form', { name: 'Tutup hari' }));
    expect(form.getByText('Rp431.000')).toBeTruthy();
    expect(form.getByText('Rp322.000')).toBeTruthy();
    expect(form.getByText('-Rp109.000')).toBeTruthy();
    expect(submit().disabled).toBe(true);
    expect(screen.getByText(/Ada selisih/)).toBeTruthy();

    type('Catatan', 'abc');
    expect(submit().disabled).toBe(true);
    type('Catatan', 'PB belum dicatat');
    expect(submit().disabled).toBe(false);
  });

  it('posts what was typed, leaving blank stock fields out, then reads the closed day', async () => {
    await open();
    type('Uang yang disetor', '431000');
    type('Tutup: dihitung', '425');
    type('Segel: masuk hari ini', '100');
    type('Tisu: dihitung', '0');
    serve(closingReport(), { closedAt: '2026-12-27T14:14:00.000Z', closedByName: 'Kepala Contoh' });
    fireEvent.click(submit());

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      '/depots/api/v1/depots/d1/daily-close',
      {
        businessDate: todayWib(),
        closing: {
          depositedCashIdr: 431000,
          stock: [
            { item: 'TUTUP', counted: 425 },
            { item: 'SEGEL', received: 100 },
            { item: 'TISU', counted: 0 },
          ],
          // the cash to hand in this screen showed, for the server to hold the close against
          seenExpectedIdr: 431000,
        },
      },
      true,
    );
    expect(await screen.findByText('Ditutup 21:14 oleh Kepala Contoh')).toBeTruthy();
    expect(screen.queryByRole('form')).toBeNull();
  });

  /*
   * What is signed is the sheet the server composes when the close arrives, not the one on the
   * screen. A late sale or a bon approved in between moves the cash to hand in: the person must
   * see the new figure before signing, never after.
   */
  it('reads the day again before closing, and shows the new figure instead of closing when it moved', async () => {
    await open();
    type('Uang yang disetor', '431000');
    expect(within(screen.getByRole('form')).getByText('Harus disetor').nextElementSibling?.textContent).toBe('Rp431.000');
    const moved = openReport();
    serve({ ...moved, deposit: { ...moved.deposit, cashInIdr: 475_000, outIdr: 74_000, expectedIdr: 401_000 } });
    fireEvent.click(submit());

    expect(await screen.findByText(/Tunai yang harus disetor berubah sejak layar ini dibuka/)).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(within(screen.getByRole('form')).getByText('Harus disetor').nextElementSibling?.textContent).toBe('Rp401.000'),
    );
    // What was typed stays, and now shows a difference that needs a reason.
    expect((screen.getByLabelText('Uang yang disetor') as HTMLInputElement).value).toBe('431000');
    expect(within(screen.getByRole('form')).getByText('Selisih').nextElementSibling?.textContent).toBe('Rp30.000');
    expect(submit().disabled).toBe(true);
  });

  // The server's own check of the figure sent with the close: a 409 is shown like any refusal,
  // and the day is read again so the new figure stands beside the sentence.
  it("shows the server's word that the figure moved, and the new figure", async () => {
    const sentence = 'Tunai yang harus disetor berubah sejak layar ini dibuka. Lihat angka yang baru, lalu tutup lagi.';
    await open();
    type('Uang yang disetor', '431000');
    post.mockImplementation(async () => {
      // by the time the close arrives the day has moved
      const moved = openReport();
      serve({ ...moved, deposit: { ...moved.deposit, expectedIdr: 401_000 } });
      throw new ApiError(409, sentence);
    });
    fireEvent.click(submit());
    expect(await screen.findByText(sentence)).toBeTruthy();
    expect(post.mock.calls[0]![1].closing.seenExpectedIdr).toBe(431000);
    await waitFor(() =>
      expect(within(screen.getByRole('form')).getByText('Harus disetor').nextElementSibling?.textContent).toBe('Rp401.000'),
    );
  });

  it('reads the day again after a refusal, so the figures beside the sentence are current', async () => {
    post.mockRejectedValue(new ApiError(400, 'Uang yang disetor berbeda dari yang harus disetor. Isi catatan alasannya dulu.'));
    await open();
    type('Uang yang disetor', '431000');
    const before = get.mock.calls.length;
    fireEvent.click(submit());
    expect(await screen.findByText(/Isi catatan alasannya dulu/)).toBeTruthy();
    // once before the post, once after the refusal
    await waitFor(() => expect(get.mock.calls.length).toBe(before + 2));
  });

  /*
   * The field keeps what was typed and the amount is read from it. It carries no length limit:
   * a browser cuts a pasted text to the limit before anything can be stripped, and "Rp1.250.000"
   * cut to nine characters reads as 12.500.
   */
  it('reads an amount as it is written here, shows what it read, and sends that', async () => {
    await open();
    const cash = screen.getByLabelText('Uang yang disetor') as HTMLInputElement;
    expect(cash.maxLength).toBe(-1);
    const read = () => within(screen.getByRole('form')).getByText('Disetor').nextElementSibling?.textContent;

    for (const [typed, shown] of [
      ['Rp1.250.000', 'Rp1.250.000'],
      ['431.000,00', 'Rp431.000'],
      ['431,000', 'Rp431.000'],
      ['Rp 431.000', 'Rp431.000'],
    ] as const) {
      type('Uang yang disetor', typed);
      expect(cash.value).toBe(typed);
      expect(read()).toBe(shown);
    }
    fireEvent.click(submit());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1].closing.depositedCashIdr).toBe(431000);
  });

  it('will not send a figure above what the server takes, and says which one', async () => {
    await open();
    type('Uang yang disetor', '1.000.000.001');
    expect(screen.getByText('Uang yang disetor terlalu besar. Periksa lagi angkanya.')).toBeTruthy();
    expect(submit().disabled).toBe(true);
    type('Uang yang disetor', '431000');
    type('Tutup: dihitung', '1000001');
    expect(screen.getByText('Ada hitungan stok yang terlalu besar. Periksa lagi angkanya.')).toBeTruthy();
    expect(submit().disabled).toBe(true);
    type('Tutup: dihitung', '1.000');
    expect((screen.getByLabelText('Tutup: dihitung') as HTMLInputElement).value).toBe('1000');
    expect(submit().disabled).toBe(false);
  });

  it('closes nothing when the confirmation is refused', async () => {
    confirm.mockResolvedValue(false);
    await open();
    type('Uang yang disetor', '431000');
    fireEvent.click(submit());
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(post).not.toHaveBeenCalled();
  });

  it("shows the server's refusal as it comes and keeps what was typed", async () => {
    const sentence = 'Masih ada 1 shift kasir terbuka. Tutup shift dulu, baru buku harian.';
    post.mockRejectedValue(new ApiError(400, sentence));
    await open();
    type('Uang yang disetor', '431000');
    fireEvent.click(submit());
    expect(await screen.findByText(sentence)).toBeTruthy();
    expect((screen.getByLabelText('Uang yang disetor') as HTMLInputElement).value).toBe('431000');
  });

  it('says what could not be read, never 0, and cannot close against it', async () => {
    await open(unreadReport());
    type('Uang yang disetor', '1000');
    expect(submit().disabled).toBe(true);
    expect(screen.getByText('Tunai yang harus disetor belum terbaca.')).toBeTruthy();
    for (const name of ['2. Meter air', '3. Penjualan per jenis', '4. Tiap nota', '5. Per kasir', '6. Per kurir', '7. Uang masuk', '8. Uang keluar']) {
      expect(within(section(name)).getByText('Belum terbaca.')).toBeTruthy();
    }
    expect(section('1. Ringkasan').textContent).toContain('—');
    expect(section('1. Ringkasan').textContent).not.toContain('Rp0');
    expect(screen.getByText('Data belum terbaca: penjualan, pembayaran')).toBeTruthy();
  });

  it('says an empty list in words', async () => {
    const full = closingReport();
    await open(
      openReport({
        notas: [],
        cashiers: [],
        couriers: [],
        meter: null,
        moneyOut: { ...full.moneyOut!, items: [] },
        attention: [],
      }),
    );
    for (const sentence of [
      'Meter tidak diisi hari ini.',
      'Tidak ada nota pada hari ini.',
      'Tidak ada penjualan konter.',
      'Tidak ada antaran.',
      'Tidak ada pengeluaran.',
      'Tidak ada.',
    ]) {
      expect(screen.getByText(sentence)).toBeTruthy();
    }
    expect(screen.queryByRole('link', { name: 'Isi meter air' })).toBeNull();
  });

  it('downloads the PDF with the token, and opens WhatsApp with the summary', async () => {
    const blob = new Blob(['%PDF'], { type: 'application/pdf' });
    getBlob.mockResolvedValue(blob);
    const windowOpen = vi.spyOn(window, 'open').mockReturnValue(null);
    await open();

    fireEvent.click(screen.getByRole('button', { name: 'Unduh PDF' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(`closing-${todayWib()}.pdf`, blob));
    expect(getBlob).toHaveBeenCalledWith(
      `/depots/api/v1/depots/d1/daily-close/report/pdf?businessDate=${todayWib()}`,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Kirim ke WhatsApp' }));
    const url = String(windowOpen.mock.calls[0]![0]);
    expect(url.startsWith('https://wa.me/?text=')).toBe(true);
    expect(decodeURIComponent(url)).toContain('BELUM DITUTUP');
    // No share sheet in this browser: no third button.
    expect(screen.queryByRole('button', { name: 'Bagikan PDF' })).toBeNull();
    windowOpen.mockRestore();
  });

  it('hands the PDF to the share sheet where the browser can take a file', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { canShare: () => true, share });
    getBlob.mockResolvedValue(new Blob(['%PDF']));
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Bagikan PDF' }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    expect(share.mock.calls[0]![0].files[0].name).toBe(`closing-${todayWib()}.pdf`);
    // The sheet names every buyer: a shared copy is logged as an export, like a saved one.
    await waitFor(() => expect(recordBrowserExport).toHaveBeenCalledWith(`closing-${todayWib()}.pdf`));

    share.mockRejectedValueOnce(new Error('NotAllowed'));
    fireEvent.click(await screen.findByRole('button', { name: 'Bagikan PDF' }));
    expect(await screen.findByText(/PDF tidak bisa dibagikan/)).toBeTruthy();
    delete (navigator as { canShare?: unknown }).canShare;
  });

  // Closed by an app build from before the report: nothing was frozen, so what is drawn is the
  // day as the data stands now, and the screen says so.
  it('says when a closed day has no stored sheet, and not when it has one', async () => {
    const close = { closedAt: '2026-12-27T14:14:00.000Z', closedByName: 'Kepala Contoh' };
    get.mockResolvedValue({ frozen: false, close, report: { ...closingReport(), date: todayWib() } });
    const first = render(<ClosingPage />);
    expect(await screen.findByText(/ditutup tanpa lembar closing tersimpan/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Tutup hari' })).toBeNull();
    first.unmount();

    serve(closingReport(), close);
    render(<ClosingPage />);
    await screen.findByText('Ditutup 21:14 oleh Kepala Contoh');
    expect(screen.queryByText(/ditutup tanpa lembar closing tersimpan/)).toBeNull();
  });

  /*
   * The phone cards, as they were seen at 360 px: a discount has no quantity and no price, and a
   * heading over an empty space read as something missing; a struck label on a voided nota read
   * as a broken screen. The last figure of a card keeps the right column so amounts line up.
   */
  it('on a phone card leaves out the label of an empty cell, and strikes the values of a voided nota only', async () => {
    const base = closingReport();
    serve(
      { ...base, sales: { ...base.sales!, otherDiscountIdr: 12_000 } },
      { closedAt: '2026-12-27T14:14:00.000Z', closedByName: 'Kepala Contoh' },
    );
    render(<ClosingPage />);
    await screen.findByText('Ditutup 21:14 oleh Kepala Contoh');

    const card = (text: string) => {
      const cell = screen.getAllByText(text).find((el) => el.closest('li'));
      if (!cell) throw new Error(`no phone card holds ${text}`);
      return cell.closest('li') as HTMLElement;
    };
    const discount = card('Potongan lain');
    expect(within(discount).getAllByRole('term').map((dt) => dt.textContent)).toEqual(['Jenis', 'Rupiah']);
    const amount = within(discount).getByText('-Rp12.000').closest('div') as HTMLElement;
    expect(amount.className).toContain('col-start-2');

    const struck = Array.from(document.querySelectorAll('li .line-through'));
    expect(struck.length).toBeGreaterThan(0);
    expect(document.querySelectorAll('li dt.line-through, li dl.line-through')).toHaveLength(0);
  });

  // Payments that could not be read are said to be unread on a nota's phone line: left out, the
  // line would read as if the nota simply had no payment worth mentioning.
  it('says on the phone line that a payment could not be read', async () => {
    const base = closingReport();
    serve(
      { ...base, notas: base.notas!.map((n) => ({ ...n, methods: null })) },
      { closedAt: '2026-12-27T14:14:00.000Z', closedByName: 'Kepala Contoh' },
    );
    render(<ClosingPage />);
    await screen.findByText('Ditutup 21:14 oleh Kepala Contoh');
    const line = within(section('4. Tiap nota')).getByText('07:24 · N-001').closest('li')!.querySelector('p');
    expect(line?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Pembeli Satu · Kasir · 4 (1 gratis) galon · Bayar belum terbaca · Kasir Contoh',
    );
  });

  it('a closed day has no form and says who closed it', async () => {
    serve(closingReport(), { closedAt: '2026-12-27T14:14:00.000Z', closedByName: null });
    render(<ClosingPage />);
    expect(await screen.findByText('Ditutup 21:14 oleh —')).toBeTruthy();
    expect(screen.queryByRole('form')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tutup hari' })).toBeNull();
  });

  it('a failed read offers another try; no depot asks for one', async () => {
    get.mockRejectedValue(new ApiError(503, 'Layanan sibuk.'));
    const first = render(<ClosingPage />);
    expect(await screen.findByText('Layanan sibuk.')).toBeTruthy();
    first.unmount();
    depot.current = null;
    render(<ClosingPage />);
    expect(screen.getByText('Pilih depot')).toBeTruthy();
  });

  it('is not offered to an account without dailyClose', () => {
    role.current = 'STAFF_DEPOT';
    render(<ClosingPage />);
    expect(screen.getByText('Khusus pimpinan depot')).toBeTruthy();
    expect(get).not.toHaveBeenCalled();
    expect(canOpenRoute('/dashboard/closing', 'STAFF_DEPOT')).toBe(false);
    expect(canOpenRoute('/dashboard/closing', 'KEPALA_DEPOT')).toBe(true);
  });
});
