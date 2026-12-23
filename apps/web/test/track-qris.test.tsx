// @vitest-environment jsdom
/*
 * HD-4: a WhatsApp order paid by QRIS, from the public tracking link. The page shows the depot's
 * QRIS and the amount while order-service sends `waQris`, and takes the receipt with no login.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, uploadFile } = vi.hoisted(() => ({ get: vi.fn(), uploadFile: vi.fn() }));

vi.mock('@/lib/use-query-param', () => ({ useQueryParam: () => 'tok-1' }));
vi.mock('@/lib/image', () => ({ compressImage: async (f: File) => f }));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, get, getCached: get }, uploadFile };
});

import PublicTrackPage from '@/app/track/page';
import { ApiError } from '@/lib/api';
import { LocaleProvider } from '@/lib/locale-context';

const TRACKING = {
  orderNumber: 'HM-1',
  status: 'CREATED',
  city: 'Bekasi',
  driverFirstName: null,
  estimatedArrivalAt: null,
  statusHistory: [{ status: 'CREATED', changedAt: '2026-12-23T03:00:00.000Z' }],
};
const QRIS = { amount: 46600, qrisImageUrl: 'https://files.example.invalid/q.png', proofSent: false };

const renderPage = () =>
  render(
    <LocaleProvider>
      <PublicTrackPage />
    </LocaleProvider>,
  );
const pick = () =>
  fireEvent.change(document.querySelector('input[type="file"]')!, {
    target: { files: [new File(['x'], 'r.png', { type: 'image/png' })] },
  });

describe('/track: the WhatsApp QRIS pay card', () => {
  beforeEach(() => {
    get.mockReset();
    uploadFile.mockReset();
  });
  afterEach(() => vi.clearAllMocks());

  it('shows the depot QRIS and the amount, and sends the receipt to the link route', async () => {
    get.mockResolvedValueOnce({ ...TRACKING, waQris: QRIS });
    get.mockResolvedValueOnce({ ...TRACKING, waQris: { ...QRIS, proofSent: true } });
    uploadFile.mockResolvedValue({ outcome: 'SENT' });
    renderPage();
    expect(await screen.findByText('Bayar dengan QRIS')).toBeTruthy();
    expect(screen.getByAltText('QRIS depot')).toBeTruthy();
    expect(screen.getByText(/46\.600/)).toBeTruthy();
    pick();
    await waitFor(() =>
      expect(uploadFile).toHaveBeenCalledWith('/payments/api/v1/payments/track/tok-1/proof', expect.any(File)),
    );
    expect(await screen.findByText(/Bukti bayar terkirim/)).toBeTruthy();
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it('keeps the cancelled-order answer on screen', async () => {
    get.mockResolvedValue({ ...TRACKING, waQris: QRIS });
    uploadFile.mockResolvedValue({ outcome: 'KEPT_CANCELLED' });
    renderPage();
    await screen.findByText('Bayar dengan QRIS');
    pick();
    expect(await screen.findByText(/Bukti bayarmu tersimpan/)).toBeTruthy();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("shows the server's sentence when the receipt is refused", async () => {
    get.mockResolvedValue({ ...TRACKING, waQris: QRIS });
    uploadFile.mockRejectedValue(new ApiError(409, 'Pembayaran pesanan ini sudah dikonfirmasi depot.'));
    renderPage();
    await screen.findByText('Bayar dengan QRIS');
    pick();
    expect((await screen.findByRole('alert')).textContent).toMatch(/sudah dikonfirmasi depot/);
  });

  it('has no card for any other order', async () => {
    get.mockResolvedValue(TRACKING);
    renderPage();
    await screen.findByText('HM-1');
    expect(screen.queryByText('Bayar dengan QRIS')).toBeNull();
  });
});
