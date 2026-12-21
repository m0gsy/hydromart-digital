// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * None of the six head-office accounts had a device registered: the phone apps ask once on first open, and a
 * browser can only ask from a tap that nothing offered. The strip is that tap, and "Kirim percobaan" is how
 * anyone learns a device is reachable before the day an approval needs it.
 */
const { getPushState, subscribeToPush, post, native } = vi.hoisted(() => ({
  getPushState: vi.fn(),
  subscribeToPush: vi.fn(),
  post: vi.fn(),
  native: { value: false },
}));
let role: string | undefined = 'HEAD_OFFICE';

vi.mock('@/lib/push', () => ({ getPushState, subscribeToPush }));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: role ? { id: 'u-1', role } : null, ready: true }),
}));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, post } };
});
vi.mock('@/lib/platform', async () => {
  const actual = await vi.importActual<typeof import('@/lib/platform')>('@/lib/platform');
  return { ...actual, isNativeShell: () => native.value };
});

import { DevicePushBanner, PushTestButton } from '@/components/notifications/device-push';
import { ToastProvider } from '@/components/toast';
import { LocaleProvider } from '@/lib/locale-context';

const renderStrip = () =>
  render(
    <LocaleProvider>
      <ToastProvider>
        <DevicePushBanner />
        <PushTestButton />
      </ToastProvider>
    </LocaleProvider>,
  );

beforeEach(() => {
  role = 'HEAD_OFFICE';
  native.value = false;
  window.sessionStorage.clear();
  getPushState.mockReset().mockResolvedValue('unsubscribed');
  subscribeToPush.mockReset().mockResolvedValue('subscribed');
  post.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe('the device strip', () => {
  it('offers the one tap that turns push on, and goes away once it is on', async () => {
    renderStrip();
    expect(await screen.findByText('Notifikasi belum aktif di perangkat ini')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Aktifkan' }));
    await waitFor(() => expect(subscribeToPush).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('Notifikasi belum aktif di perangkat ini')).toBeNull());
  });

  it('says why when the browser blocks notifications, and offers no button that cannot work', async () => {
    getPushState.mockResolvedValue('denied');
    renderStrip();
    expect(await screen.findByText('Notifikasi diblokir di browser ini')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Aktifkan' })).toBeNull();
  });

  it('tells the person when turning it on did not work', async () => {
    subscribeToPush.mockResolvedValue('unsubscribed');
    renderStrip();
    fireEvent.click(await screen.findByRole('button', { name: 'Aktifkan' }));
    expect(await screen.findByText(/gagal|tidak/i)).toBeTruthy();
    // Still offered: the person can try again.
    expect(screen.getByRole('button', { name: 'Aktifkan' })).toBeTruthy();
  });

  it('is put off for the visit, not for good', async () => {
    const first = renderStrip();
    fireEvent.click(await screen.findByRole('button', { name: 'Nanti' }));
    expect(screen.queryByText('Notifikasi belum aktif di perangkat ini')).toBeNull();
    expect(window.sessionStorage.getItem('hm.device-push-banner.dismissed')).toBe('1');
    first.unmount();
    window.sessionStorage.clear();
    renderStrip();
    expect(await screen.findByText('Notifikasi belum aktif di perangkat ini')).toBeTruthy();
  });

  it.each([
    ['a device already registered', () => getPushState.mockResolvedValue('subscribed')],
    ['a browser that cannot push at all', () => getPushState.mockResolvedValue('unsupported')],
    ['a customer', () => (role = 'CUSTOMER')],
    ['nobody signed in', () => (role = undefined)],
    ['the phone app, which asks on its own', () => (native.value = true)],
  ])('shows nothing for %s', async (_name, arrange) => {
    arrange();
    renderStrip();
    // Let the state read settle before asserting there is nothing.
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Notifikasi belum aktif di perangkat ini')).toBeNull();
    expect(screen.queryByText('Notifikasi diblokir di browser ini')).toBeNull();
  });
});

describe('"Kirim percobaan"', () => {
  it('says how many devices it reached', async () => {
    post.mockResolvedValue({ devices: 2, delivered: 1 });
    renderStrip();
    fireEvent.click(await screen.findByRole('button', { name: 'Kirim percobaan' }));
    expect(await screen.findByText('Terkirim ke 1 dari 2 perangkat.')).toBeTruthy();
    expect(post).toHaveBeenCalledWith('/crm/api/v1/push/test', undefined, true);
  });

  it('says so when no device is registered, and when none received it', async () => {
    post.mockResolvedValueOnce({ devices: 0, delivered: 0 });
    renderStrip();
    fireEvent.click(await screen.findByRole('button', { name: 'Kirim percobaan' }));
    expect(await screen.findByText(/Belum ada perangkat terdaftar/)).toBeTruthy();

    post.mockResolvedValueOnce({ devices: 3, delivered: 0 });
    fireEvent.click(screen.getByRole('button', { name: 'Kirim percobaan' }));
    expect(await screen.findByText(/Dikirim ke 3 perangkat, tetapi belum ada yang menerima/)).toBeTruthy();
  });

  it('says when the test itself could not be sent', async () => {
    post.mockRejectedValue(new Error('network'));
    renderStrip();
    fireEvent.click(await screen.findByRole('button', { name: 'Kirim percobaan' }));
    expect(await screen.findByText('Percobaan tidak bisa dikirim. Coba lagi.')).toBeTruthy();
  });
});
