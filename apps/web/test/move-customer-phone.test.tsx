// @vitest-environment jsdom
/** F-002: a super admin moves a customer whose old number is dead. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { get, patch } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
const who = { role: 'SUPER_ADMIN' };
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { ...actual.api, get, patch } };
});
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ customer: { id: 'u1', role: who.role }, ready: true }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/hq/customers',
  useSearchParams: () => new URLSearchParams(),
}));

import HqCustomersPage from '@/app/hq/customers/page';
import { ConfirmProvider } from '@/components/confirm';
import { ToastProvider } from '@/components/toast';
import { ApiError } from '@/lib/api';
import { LocaleProvider } from '@/lib/locale-context';

afterEach(() => vi.clearAllMocks());

const OLD = '+6281200000001';
const NEW = '+6281200000002';
const account = (over: object = {}) => ({ id: 'c-1', fullName: 'Budi', phone: OLD, role: 'CUSTOMER', createdAt: '2026-11-20T01:00:00.000Z', ...over });

/** Opens the customer, as head office finds one. `accounts` is who holds which number. */
async function open(accounts: Record<string, object> = { [OLD]: account() }) {
  window.history.replaceState({}, '', `/hq/customers?phone=${encodeURIComponent(OLD)}`);
  get.mockImplementation(async (url: string) => {
    const phone = decodeURIComponent(String(url).split('lookup?phone=')[1] ?? '');
    if (accounts[phone]) return accounts[phone];
    throw new ApiError(404, 'none');
  });
  render(
    <LocaleProvider>
      <ToastProvider>
        <ConfirmProvider>
          <HqCustomersPage />
        </ConfirmProvider>
      </ToastProvider>
    </LocaleProvider>,
  );
  await waitFor(() => expect(screen.getByText('Budi')).toBeTruthy());
}

const askFor = (phone: string) => {
  fireEvent.click(screen.getByText('Ganti nomor pelanggan'));
  fireEvent.change(screen.getByLabelText('Nomor baru'), { target: { value: phone } });
  fireEvent.submit(screen.getByLabelText('Nomor baru').closest('form')!);
};
/** The button in the dialog on top; the form has one with the same words. */
const agree = async (text: string, label: string) => {
  const dialog = (await screen.findByText(text)).closest('[role="dialog"], [role="alertdialog"]')!;
  fireEvent.click([...dialog.querySelectorAll('button')].find((b) => b.textContent === label)!);
};

describe('moving a customer to another number', () => {
  it('is offered to a super admin only, and never for a staff login', async () => {
    who.role = 'HEAD_OFFICE';
    await open();
    expect(screen.queryByText('Ganti nomor pelanggan')).toBeNull();
    who.role = 'SUPER_ADMIN';
  });

  it('sends staff to HR by not offering it', async () => {
    await open({ [OLD]: account({ role: 'STAFF_DEPOT' }) });
    expect(screen.queryByText('Ganti nomor pelanggan')).toBeNull();
  });

  it('names both numbers before it moves anything, then shows the account on the new one', async () => {
    const accounts: Record<string, object> = { [OLD]: account() };
    await open(accounts);
    patch.mockImplementation(async () => (accounts[NEW] = account({ phone: NEW })));
    askFor(` ${NEW} `);
    const asked = `Pindahkan akun Budi dari ${OLD} ke ${NEW}? Pemegang nomor baru akan bisa masuk ke akun ini.`;
    await screen.findByText(asked);
    expect(patch).not.toHaveBeenCalled();

    await agree(asked, 'Ganti nomor');
    await waitFor(() => expect(get.mock.calls.some(([u]) => String(u).endsWith(encodeURIComponent(NEW)))).toBe(true));
    expect(patch).toHaveBeenCalledWith('/auth/api/v1/auth/customers/c-1/phone', { phone: NEW, seenPhone: OLD, closeUnusedCustomer: undefined }, true);
  });

  it('asks again, naming the account, before it closes an unused one', async () => {
    await open({ [OLD]: account(), [NEW]: account({ id: 'c-2', fullName: 'Budi Dua', phone: NEW }) });
    patch.mockRejectedValueOnce(new ApiError(409, 'x', 'AUTH_PHONE_UNUSED_CUSTOMER')).mockResolvedValueOnce(account({ phone: NEW }));
    askFor(NEW);
    await agree(`Pindahkan akun Budi dari ${OLD} ke ${NEW}? Pemegang nomor baru akan bisa masuk ke akun ini.`, 'Ganti nomor');
    const asked = 'Nomor baru dipakai akun atas nama Budi Dua yang belum pernah dipakai belanja. Tutup akun itu, lalu pindahkan nomornya ke sini?';
    await screen.findByText(asked);
    expect(patch).toHaveBeenCalledTimes(1);
    await agree(asked, 'Tutup dan pindahkan');
    await waitFor(() => expect(patch).toHaveBeenLastCalledWith(expect.any(String), { phone: NEW, seenPhone: OLD, closeUnusedCustomer: true }, true));
  });

  it('says why a number in use cannot be taken', async () => {
    await open();
    patch.mockRejectedValueOnce(new ApiError(409, 'Nomor ini sudah terdaftar. Silakan masuk.', 'AUTH_PHONE_TAKEN'));
    askFor(NEW);
    await agree(`Pindahkan akun Budi dari ${OLD} ke ${NEW}? Pemegang nomor baru akan bisa masuk ke akun ini.`, 'Ganti nomor');
    expect(await screen.findByText(/Dua akun tidak bisa digabung/)).toBeTruthy();
  });
});
