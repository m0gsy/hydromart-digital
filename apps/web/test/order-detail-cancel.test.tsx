// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, patch, post, me, shift } = vi.hoisted(() => ({
  shift: { value: null as null | { status: string; openedAt: string } },
  get: vi.fn(),
  patch: vi.fn(),
  post: vi.fn(),
  me: { role: 'STAFF_DEPOT' },
}));

vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({ depots: [], selected: null, selectedId: null, scopedId: null, ready: true }),
}));
vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, patch, post },
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u-1', role: me.role } }),
}));

import { ConfirmProvider } from '@/components/confirm';
import { OrderDetail } from '@/components/dashboard/order-detail';
import { ToastProvider } from '@/components/toast';
import { LocaleProvider } from '@/lib/locale-context';

const order = (extra: object) =>
  ({
    id: 'ord-1',
    orderNumber: 'HM-0001',
    status: 'PREPARING',
    depotId: 'depot-a',
    recipientName: 'Ani',
    phone: '0899',
    deliveryAddress: 'Jl. Satu',
    items: [],
    history: [],
    subtotal: 0,
    deliveryFee: 0,
    discount: 0,
    total: 0,
    createdAt: '2026-12-12T07:44:00.000Z',
    ...extra,
  }) as never;

const show = (role: string, extra: object = {}) => {
  me.role = role;
  render(
    <LocaleProvider>
      <ToastProvider>
        <ConfirmProvider>
          <OrderDetail order={order(extra)} onClose={vi.fn()} onChanged={vi.fn()} />
        </ConfirmProvider>
      </ToastProvider>
    </LocaleProvider>,
  );
};
const button = () => screen.queryByRole('button', { name: 'Batalkan pesanan' });

async function cancelWith(reason: string) {
  fireEvent.click(button()!);
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: reason } });
  const confirm = screen.getAllByRole('button', { name: 'Batalkan pesanan' }).at(-1)!;
  fireEvent.click(confirm);
}

beforeEach(() => {
  // The courier picker on a PREPARING order reads lists; an array answers every one of them.
  get.mockReset().mockImplementation(async (path: string) => {
    if (String(path).includes('cashier-shifts/current')) return shift.value;
    return String(path).includes('/payments') ? { items: [] } : [];
  });
  shift.value = { status: 'OPEN', openedAt: '2026-12-12T07:00:00.000Z' };
  patch.mockReset().mockResolvedValue({});
  post.mockReset().mockResolvedValue({});
});

describe('order panel · Batalkan pesanan', () => {
  it('lets depot staff cancel an order no courier has yet, with the reason', async () => {
    show('STAFF_DEPOT');
    await cancelWith('salah input');
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        expect.stringContaining('ord-1/status'),
        { status: 'CANCELLED', note: 'salah input', onlyBeforeCourier: true },
        true,
      ),
    );
    expect(post).not.toHaveBeenCalled();
  });

  it('sends a counter sale through the till void, never the status path', async () => {
    show('KEPALA_DEPOT', { isWalkIn: true, cashierId: 'u-1' });
    await waitFor(() => expect(button()).not.toBeNull());
    await cancelWith('salah input');
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        expect.stringContaining('walk-in/ord-1/void'),
        { reason: 'salah input' },
        true,
      ),
    );
    expect(patch).not.toHaveBeenCalled();
  });

  it('offers nothing once a courier has it, or on a counter sale to a role that cannot sell', () => {
    show('STAFF_DEPOT', { status: 'ON_DELIVERY' });
    expect(button()).toBeNull();
    show('STAFF_DEPOT', { isWalkIn: true });
    expect(button()).toBeNull();
  });

  it('offers nothing on an order back in the queue after a courier had it', () => {
    show('STAFF_DEPOT', { history: [{ status: 'ON_DELIVERY', createdAt: '2026-12-12T08:00:00.000Z' }] });
    expect(button()).toBeNull();
  });

  // The server refuses each of these, so no button may offer them.
  it.each([
    ['another cashier rang it up', 'u-2', { status: 'OPEN', openedAt: '2026-12-12T07:00:00.000Z' }],
    ['it was sold before the open shift', 'u-1', { status: 'OPEN', openedAt: '2026-12-12T09:00:00.000Z' }],
    ['no shift is open', 'u-1', null],
  ])('offers nothing on a counter sale when %s', async (_why, cashierId, open) => {
    shift.value = open;
    show('KEPALA_DEPOT', { isWalkIn: true, cashierId });
    await new Promise((r) => setTimeout(r, 30));
    expect(button()).toBeNull();
  });
});
