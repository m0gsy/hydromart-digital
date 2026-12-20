// @vitest-environment jsdom
/*
 * "Ambil sendiri" at the counter: the handover panel in the Ops order sheet.
 *
 * The server completes a pick-up through ONE road (POST .../pickup-handover) and never looks at
 * payment, so this panel is the payment gate. What these pin: the empties answer is required
 * (0 is an answer), a PENDING payment blocks the handover, an unpaid order takes its money here
 * with the method chosen every time, and a handover whose money leg fails is NOT reported as a
 * failed handover: it says the goods are out and retries the money alone.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, patch, post, auth } = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  post: vi.fn(),
  auth: { role: 'KEPALA_DEPOT' },
}));

vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({ depots: [], selected: null, selectedId: null, scopedId: null, ready: true }),
}));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, get, getCached: get, patch, post } };
});
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'kd-1', role: auth.role } }),
}));

import { ApiError } from '@/lib/api';
import { ConfirmProvider } from '@/components/confirm';
import { OrderDetail } from '@/components/dashboard/order-detail';
import { PickupHandover } from '@/components/dashboard/pickup-handover';
import { ToastProvider } from '@/components/toast';
import { endpoints } from '@/lib/endpoints';
import { LocaleProvider } from '@/lib/locale-context';
import type { Order } from '@/lib/types';

type Row = { id: string; status: string; method: string };

/** A pick-up with two galons: the common case, where the empties answer is owed. */
const GALON_LINE = {
  id: 'i1',
  productId: 'p1',
  productName: 'Air Galon 19L',
  sku: 'AIR',
  unit: 'Galon',
  unitPrice: 20000,
  quantity: 2,
  lineTotal: 40000,
  isGallon: true,
};
const DUS_LINE = { ...GALON_LINE, id: 'i2', productName: 'Air Dus', isGallon: false };

function makeOrder(over: Record<string, unknown> = {}): Order {
  return {
    id: 'ord-1',
    orderNumber: 'HM-0042',
    trackingToken: null,
    customerId: 'cust-1',
    depotId: 'depot-a',
    status: 'CONFIRMED',
    recipientName: 'Ani',
    phone: '0899',
    addressLine: 'Ambil langsung di depot',
    items: [GALON_LINE],
    history: [],
    subtotal: 40000,
    deliveryFee: 0,
    discount: 0,
    total: 40000,
    reviewed: false,
    isWalkIn: false,
    isPickup: true,
    driverName: null,
    driverPhone: null,
    estimatedArrivalAt: null,
    createdAt: '2026-12-11T02:00:00.000Z',
    ...over,
  } as unknown as Order;
}

/** What the payments read answers; each test sets it before mounting. */
let payments: Row[] = [];
let payTo = {
  name: 'Depot A',
  paymentBankName: 'BCA',
  paymentBankAccountNumber: '1234567890',
  paymentBankAccountHolder: 'PT Hydro',
  paymentQrisImageUrl: 'https://img.example/qris.png',
};

const urls = () => post.mock.calls.map((c) => String(c[0]));
const callsTo = (url: string) => post.mock.calls.filter((c) => c[0] === url);

beforeEach(() => {
  auth.role = 'KEPALA_DEPOT';
  payments = [];
  payTo = {
    name: 'Depot A',
    paymentBankName: 'BCA',
    paymentBankAccountNumber: '1234567890',
    paymentBankAccountHolder: 'PT Hydro',
    paymentQrisImageUrl: 'https://img.example/qris.png',
  };
  get.mockReset().mockImplementation(async (path: string) => {
    if (path.includes('/payments/for-order/')) {
      return { items: payments, total: payments.length, page: 1, limit: 20 };
    }
    if (path.includes('/payment-info')) return payTo;
    return { items: [] };
  });
  patch.mockReset().mockResolvedValue({});
  post.mockReset().mockImplementation(async (path: string) => {
    if (path === endpoints.payments.initiateStaff) return { id: 'pay-9' };
    return {};
  });
});

function Providers({ children }: { children: React.ReactNode }) {
  return (
    <LocaleProvider>
      <ToastProvider>
        <ConfirmProvider>{children}</ConfirmProvider>
      </ToastProvider>
    </LocaleProvider>
  );
}

function mount(order: Order) {
  const onDone = vi.fn();
  const onChanged = vi.fn();
  render(
    <Providers>
      <PickupHandover order={order} onDone={onDone} onChanged={onChanged} />
    </Providers>,
  );
  return { onDone, onChanged };
}

const mountDetail = (order: Order) =>
  render(
    <Providers>
      <OrderDetail order={order} onClose={() => {}} onChanged={() => {}} />
    </Providers>,
  );

/** The panel has answered once the payments read is in: one of its three payment states shows. */
const settled = () =>
  screen.findByText(/Sudah dibayar|menunggu konfirmasi|Cara bayar|Pembayaran belum tercatat/);

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;

/** Press the main button and accept the dialog it opens. */
async function pressAndConfirm(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(button(name));
  const dialog = await screen.findByRole('alertdialog');
  await user.click(within(dialog).getByRole('button', { name }));
}

const rowOf = (label: string) => screen.getByText(label).parentElement as HTMLElement;

describe('the empties answer', () => {
  it('is required when the order has galons: blank blocks, 0 is accepted, more than were sold is refused', async () => {
    payments = [{ id: 'pay-1', status: 'PAID', method: 'TRANSFER' }];
    const user = userEvent.setup();
    mount(makeOrder());
    await settled();
    const empties = screen.getByLabelText('Galon kosong dibawa');

    expect(button('Serahkan').disabled).toBe(true);

    await user.type(empties, '0');
    expect(button('Serahkan').disabled).toBe(false);

    await user.clear(empties);
    await user.type(empties, '3');
    expect(button('Serahkan').disabled).toBe(true);
    expect(screen.getByText('Isi bilangan bulat dari 0 sampai 2.')).toBeTruthy();

    await user.clear(empties);
    await user.type(empties, '2');
    expect(button('Serahkan').disabled).toBe(false);

    await user.clear(empties);
    expect(button('Serahkan').disabled).toBe(true);
  });

  it('is not asked, and not sent, when the order has no galons', async () => {
    payments = [{ id: 'pay-1', status: 'PAID', method: 'QRIS' }];
    const user = userEvent.setup();
    const { onDone } = mount(makeOrder({ items: [DUS_LINE], total: 30000 }));
    await settled();

    expect(screen.queryByLabelText('Galon kosong dibawa')).toBeNull();
    expect(button('Serahkan').disabled).toBe(false);

    await pressAndConfirm(user, 'Serahkan');

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(post.mock.calls).toEqual([[endpoints.orders.pickupHandover('ord-1'), {}, true]]);
  });
});

describe('what the payments read decides', () => {
  it('a PENDING payment disables the handover and says where to settle it; "Periksa lagi" re-reads', async () => {
    payments = [{ id: 'pay-1', status: 'PENDING', method: 'TRANSFER' }];
    const user = userEvent.setup();
    mount(makeOrder({ items: [DUS_LINE] }));
    await settled();

    expect(button('Serahkan').disabled).toBe(true);
    // The method as a word ("Transfer bank"), not the code the payment row carries.
    expect(screen.getByText(/Transfer bank masih menunggu konfirmasi/)).toBeTruthy();
    expect(screen.getByText(/panel pembayaran di atas/)).toBeTruthy();
    // Nothing to collect while a payment is in flight: no method choice.
    expect(screen.queryByText('Cara bayar')).toBeNull();

    // The cashier confirmed it in the panel above; the check picks that up.
    payments = [{ id: 'pay-1', status: 'PAID', method: 'TRANSFER' }];
    await user.click(button('Periksa lagi'));

    await screen.findByText(/Sudah dibayar/);
    expect(button('Serahkan').disabled).toBe(false);
  });

  it('a PAID payment shows "sudah dibayar" and no payment block at all', async () => {
    payments = [{ id: 'pay-1', status: 'PAID', method: 'QRIS' }];
    mount(makeOrder({ items: [DUS_LINE] }));

    await screen.findByText(/Sudah dibayar/);
    expect(screen.queryByText('Cara bayar')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tunai' })).toBeNull();
    expect(screen.queryByLabelText('Uang tunai diterima')).toBeNull();
  });

  it('fails closed when the payments cannot be read: no handover, and a way to try again', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.includes('/payments/for-order/')) throw new ApiError(503, 'down');
      return { items: [] };
    });
    mount(makeOrder({ items: [DUS_LINE] }));

    await screen.findByRole('button', { name: 'Coba lagi' });
    expect(button('Serahkan').disabled).toBe(true);
  });

  it('asks for no payment on a free order, and hands it over alone', async () => {
    const user = userEvent.setup();
    const { onDone } = mount(makeOrder({ items: [DUS_LINE], total: 0, subtotal: 0 }));
    await waitFor(() => expect(button('Serahkan').disabled).toBe(false));
    expect(screen.queryByText('Cara bayar')).toBeNull();

    await pressAndConfirm(user, 'Serahkan');

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(urls()).toEqual([endpoints.orders.pickupHandover('ord-1')]);
  });
});

describe('taking the money at the counter', () => {
  it('needs a method every time: none is preselected, and the handover waits for one', async () => {
    const user = userEvent.setup();
    mount(makeOrder({ items: [DUS_LINE] }));
    await settled();

    for (const name of ['Tunai', 'QRIS', 'TRANSFER']) {
      expect(button(name).getAttribute('aria-pressed')).toBe('false');
    }
    expect(screen.getByText(/Pilih cara bayar dulu/)).toBeTruthy();
    expect(button('Serahkan').disabled).toBe(true);

    await user.click(button('QRIS'));
    expect(button('QRIS').getAttribute('aria-pressed')).toBe('true');
    expect(button('Serahkan').disabled).toBe(false);
    // QRIS and transfer take no amount: nothing to type.
    expect(screen.queryByLabelText('Uang tunai diterima')).toBeNull();
  });

  it('offers QRIS and transfer only when the depot has set them up', async () => {
    payTo = {
      ...payTo,
      paymentQrisImageUrl: null as unknown as string,
      paymentBankAccountNumber: null as unknown as string,
    };
    mount(makeOrder({ items: [DUS_LINE] }));
    await settled();
    await waitFor(() => expect(screen.getByText(/belum diatur depot/)).toBeTruthy());

    expect(button('QRIS').disabled).toBe(true);
    expect(button('TRANSFER').disabled).toBe(true);
    expect(button('Tunai').disabled).toBe(false);
  });

  it('shows the change for cash, and the shortfall (blocking) when it is below the total', async () => {
    const user = userEvent.setup();
    mount(makeOrder({ items: [DUS_LINE] }));
    await settled();
    await user.click(button('Tunai'));
    const cash = screen.getByLabelText('Uang tunai diterima');

    // Nothing typed yet: not "short", and the button waits.
    expect(button('Serahkan').disabled).toBe(true);
    expect(screen.queryByText(/^Kurang /)).toBeNull();

    await user.type(cash, '10000');
    expect(screen.getByText('Kurang Rp 30.000.')).toBeTruthy();
    expect(rowOf('Masih kurang').textContent).toMatch(/30\.000/);
    expect(button('Serahkan').disabled).toBe(true);

    await user.clear(cash);
    await user.type(cash, '50000');
    expect(screen.queryByText(/^Kurang /)).toBeNull();
    expect(rowOf('Kembalian').textContent).toMatch(/10\.000/);
    expect(button('Serahkan').disabled).toBe(false);
  });

  it('hands over, then initiates and confirms the cash, in that order with these bodies', async () => {
    const user = userEvent.setup();
    const { onDone, onChanged } = mount(makeOrder());
    await settled();
    await user.type(screen.getByLabelText('Galon kosong dibawa'), '1');
    await user.click(button('Tunai'));
    await user.type(screen.getByLabelText('Uang tunai diterima'), '50000');

    await pressAndConfirm(user, 'Serahkan');

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(post.mock.calls).toEqual([
      [endpoints.orders.pickupHandover('ord-1'), { emptiesReturned: 1 }, true],
      [
        endpoints.payments.initiateStaff,
        {
          orderId: 'ord-1',
          method: 'CASH',
          amount: 40000,
          customerId: 'cust-1',
          depotId: 'depot-a',
        },
        true,
      ],
      [endpoints.payments.confirm('pay-9'), { cashReceived: 50000 }, true],
    ]);
    // The first press did everything, so nothing else needed telling the list behind.
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('confirms a QRIS payment with no body', async () => {
    const user = userEvent.setup();
    const { onDone } = mount(makeOrder({ items: [DUS_LINE], total: 30000 }));
    await settled();
    await user.click(button('QRIS'));

    await pressAndConfirm(user, 'Serahkan');

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(post.mock.calls.at(-1)).toEqual([endpoints.payments.confirm('pay-9'), undefined, true]);
  });

  it('asks first, and posts nothing when the dialog is cancelled', async () => {
    payments = [{ id: 'pay-1', status: 'PAID', method: 'QRIS' }];
    const user = userEvent.setup();
    const { onDone } = mount(makeOrder({ items: [DUS_LINE] }));
    await settled();

    await user.click(button('Serahkan'));
    const dialog = await screen.findByRole('alertdialog');
    expect(post).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain('HM-0042');
    await user.click(within(dialog).getByRole('button', { name: /batal|cancel/i }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(post).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe('a handover whose money leg fails', () => {
  async function handOverThenFailToConfirm() {
    let confirms = 0;
    post.mockImplementation(async (path: string) => {
      if (path === endpoints.payments.initiateStaff) return { id: 'pay-9' };
      if (path === endpoints.payments.confirm('pay-9')) {
        confirms += 1;
        if (confirms === 1) throw new ApiError(502, 'Payment service is down');
      }
      return {};
    });
    const user = userEvent.setup();
    const handlers = mount(makeOrder({ items: [DUS_LINE] }));
    await settled();
    await user.click(button('Tunai'));
    await user.type(screen.getByLabelText('Uang tunai diterima'), '40000');
    await pressAndConfirm(user, 'Serahkan');
    await screen.findByText('Barang sudah diserahkan, pembayaran belum tercatat');
    return { user, ...handlers };
  }

  it('is not called a failed handover: it warns that the goods are out and keeps the error', async () => {
    const { onDone, onChanged } = await handOverThenFailToConfirm();

    expect(screen.getByRole('alert').textContent).toContain('Payment service is down');
    // The sheet stays open, but what is behind it learns the order is COMPLETED now.
    expect(onDone).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
    // The handover cannot be pressed twice; the only thing left is the money.
    expect(screen.queryByRole('button', { name: 'Serahkan' })).toBeNull();
    // The payment row exists, so the method and the amount are frozen under the retry.
    expect(button('Tunai').disabled).toBe(true);
    expect(screen.getByLabelText('Uang tunai diterima')).toHaveProperty('disabled', true);
  });

  it('retries ONLY the payment leg, on the row it already created, then finishes', async () => {
    const { user, onDone } = await handOverThenFailToConfirm();

    await user.click(button('Coba catat lagi'));

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(callsTo(endpoints.orders.pickupHandover('ord-1'))).toHaveLength(1);
    expect(callsTo(endpoints.payments.initiateStaff)).toHaveLength(1);
    expect(callsTo(endpoints.payments.confirm('pay-9'))).toHaveLength(2);
    // No second dialog for a retry the cashier already agreed to.
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('keeps the warning on screen while the retry is running, not just before and after', async () => {
    let release: () => void = () => {};
    let confirms = 0;
    post.mockImplementation(async (path: string) => {
      if (path === endpoints.payments.initiateStaff) return { id: 'pay-9' };
      if (path === endpoints.payments.confirm('pay-9')) {
        confirms += 1;
        if (confirms === 1) throw new ApiError(502, 'Payment service is down');
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return {};
    });
    const user = userEvent.setup();
    const { onDone } = mount(makeOrder({ items: [DUS_LINE] }));
    await settled();
    await user.click(button('QRIS'));
    await pressAndConfirm(user, 'Serahkan');
    await screen.findByText('Barang sudah diserahkan, pembayaran belum tercatat');

    await user.click(button('Coba catat lagi'));
    await waitFor(() => expect(confirms).toBe(2));

    // The retry has not answered yet: the warning has not blinked off, and nothing finished early.
    expect(screen.getByText('Barang sudah diserahkan, pembayaran belum tercatat')).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();

    release();
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it('keeps the warning and the retry when the retry fails too', async () => {
    post.mockImplementation(async (path: string) => {
      if (path === endpoints.payments.initiateStaff) throw new Error('offline');
      return {};
    });
    const user = userEvent.setup();
    const { onDone } = mount(makeOrder({ items: [DUS_LINE] }));
    await settled();
    await user.click(button('QRIS'));
    await pressAndConfirm(user, 'Serahkan');
    await screen.findByText('Barang sudah diserahkan, pembayaran belum tercatat');
    // Not an ApiError: the screen says what it knows in its own words.
    expect(screen.getByRole('alert').textContent).toContain('Pembayaran belum bisa dicatat');

    await user.click(button('Coba catat lagi'));
    await waitFor(() => expect(callsTo(endpoints.payments.initiateStaff)).toHaveLength(2));

    expect(
      await screen.findByText('Barang sudah diserahkan, pembayaran belum tercatat'),
    ).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
    expect(callsTo(endpoints.orders.pickupHandover('ord-1'))).toHaveLength(1);
  });
});

describe('an order that was handed over with no payment recorded', () => {
  it('offers "Catat pembayaran" on reopening, and never a second handover or an empties count', async () => {
    const user = userEvent.setup();
    const { onDone } = mount(makeOrder({ status: 'COMPLETED' }));
    await screen.findByText('Pembayaran belum tercatat');

    expect(screen.queryByRole('button', { name: 'Serahkan' })).toBeNull();
    expect(screen.queryByLabelText('Galon kosong dibawa')).toBeNull();
    expect(button('Catat pembayaran').disabled).toBe(true);

    await user.click(button('Tunai'));
    await user.type(screen.getByLabelText('Uang tunai diterima'), '50000');
    await pressAndConfirm(user, 'Catat pembayaran');

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(urls()).toEqual([endpoints.payments.initiateStaff, endpoints.payments.confirm('pay-9')]);
    expect(callsTo(endpoints.orders.pickupHandover('ord-1'))).toHaveLength(0);
  });

  it('treats a finished order whose only payments failed the same way', async () => {
    payments = [{ id: 'pay-0', status: 'FAILED', method: 'TRANSFER' }];
    mount(makeOrder({ status: 'COMPLETED' }));

    expect(await screen.findByText('Pembayaran belum tercatat')).toBeTruthy();
    expect(button('Catat pembayaran')).toBeTruthy();
  });

  it.each([
    ['paid', 'PAID'],
    ['still pending (the panel above settles it)', 'PENDING'],
    ['refunded (it was paid and given back)', 'REFUNDED'],
  ])('shows nothing for a finished order whose payment is %s', async (_label, status) => {
    payments = [{ id: 'pay-1', status, method: 'QRIS' }];
    mount(makeOrder({ status: 'COMPLETED' }));

    await waitFor(() =>
      expect(get).toHaveBeenCalledWith(expect.stringContaining('/payments/for-order/'), true),
    );
    await waitFor(() => expect(screen.queryByText('Pembayaran belum tercatat')).toBeNull());
    expect(screen.queryByRole('button', { name: /Catat pembayaran|Serahkan/ })).toBeNull();
  });
});

describe('when the handover itself is refused', () => {
  it('says to open a shift, in the cashier’s words, and offers the same button again', async () => {
    post.mockRejectedValueOnce(
      new ApiError(
        422,
        'Buka shift kasir dulu sebelum mencatat penjualan di konter.',
        'ORDER_NO_OPEN_SHIFT',
      ),
    );
    payments = [{ id: 'pay-1', status: 'PAID', method: 'QRIS' }];
    const user = userEvent.setup();
    const { onDone, onChanged } = mount(makeOrder({ items: [DUS_LINE] }));
    await settled();

    await pressAndConfirm(user, 'Serahkan');

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Buka shift kasir dulu di halaman Kasir');
    expect(onDone).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(callsTo(endpoints.payments.initiateStaff)).toHaveLength(0);
    expect(button('Serahkan').disabled).toBe(false);
  });

  it("shows the server's own sentence for any other refusal", async () => {
    post.mockRejectedValueOnce(
      new ApiError(
        422,
        'Isi jumlah galon kosong yang diterima, isi 0 bila pelanggan tidak membawa galon kosong.',
        'ORDER_EMPTIES_REQUIRED',
      ),
    );
    payments = [{ id: 'pay-1', status: 'PAID', method: 'QRIS' }];
    const user = userEvent.setup();
    mount(makeOrder());
    await settled();
    await user.type(screen.getByLabelText('Galon kosong dibawa'), '0');

    await pressAndConfirm(user, 'Serahkan');

    expect((await screen.findByRole('alert')).textContent).toContain('Isi jumlah galon kosong');
  });

  it('says the status moved, and refreshes the list, when the order was already handed over', async () => {
    post.mockRejectedValueOnce(
      new ApiError(
        409,
        'Cannot move an order from COMPLETED to COMPLETED.',
        'ORDER_INVALID_STATUS_TRANSITION',
      ),
    );
    payments = [{ id: 'pay-1', status: 'PAID', method: 'QRIS' }];
    const user = userEvent.setup();
    const { onChanged } = mount(makeOrder({ items: [DUS_LINE] }));
    await settled();

    await pressAndConfirm(user, 'Serahkan');

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Status pesanan sudah berubah',
    );
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});

describe('who sees the action', () => {
  it('shows a role without the counter capability a read-only note, and reads no payment', async () => {
    auth.role = 'STAFF_DEPOT';
    mount(makeOrder());

    expect(
      await screen.findByText(/Penyerahannya dilakukan petugas kasir depot/),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Serahkan' })).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('shows that role nothing on a finished order', () => {
    auth.role = 'STAFF_DEPOT';
    mount(makeOrder({ status: 'COMPLETED' }));

    expect(screen.queryByText(/Penyerahannya dilakukan/)).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('leaves a counter pick-up to the till: no handover, and no "catat pembayaran" for an old sale', () => {
    // The pick-up flag was backfilled onto every old counter sale; recording money against one
    // would land in today's shift.
    mount(makeOrder({ status: 'COMPLETED', isWalkIn: true }));

    expect(screen.queryByText('Pembayaran belum tercatat')).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('renders nothing for a cancelled order', () => {
    mount(makeOrder({ status: 'CANCELLED' }));

    expect(screen.queryByRole('region')).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });
});

describe('in the order sheet', () => {
  beforeEach(() => {
    payments = [];
  });

  it('badges a pick-up, and offers only the accept step: CREATED to CONFIRMED', async () => {
    const user = userEvent.setup();
    mountDetail(makeOrder({ status: 'CREATED', items: [DUS_LINE] }));

    expect(await screen.findByText('AMBIL SENDIRI')).toBeTruthy();
    await user.click(button(/Lanjut ke/));

    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        endpoints.orders.status('ord-1'),
        { status: 'CONFIRMED' },
        true,
      ),
    );
  });

  it('offers no advance step once accepted: the handover is what completes it', async () => {
    mountDetail(makeOrder({ status: 'CONFIRMED', items: [DUS_LINE] }));

    await screen.findByRole('button', { name: 'Serahkan' });
    expect(screen.queryByRole('button', { name: /Lanjut ke/ })).toBeNull();
  });

  it('never renders the courier panel for a pick-up, whatever its status', async () => {
    mountDetail(makeOrder({ status: 'PREPARING', items: [DUS_LINE] }));

    await screen.findByText('AMBIL SENDIRI');
    expect(screen.queryByRole('button', { name: /Tugaskan/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Lanjut ke/ })).toBeNull();
    expect(get.mock.calls.some((c) => String(c[0]).includes('/auth/drivers'))).toBe(false);
  });

  it('keeps the courier panel for a delivery in the same state', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.includes('/auth/drivers')) {
        return [
          { id: 'drv-1', fullName: 'Budi', phone: '0811', role: 'STAFF_DEPOT', status: 'ACTIVE' },
        ];
      }
      // Who is on shift is a plain list, unlike every other read here.
      if (path.includes('/shifts')) return [];
      return { items: [] };
    });
    mountDetail(makeOrder({ status: 'PREPARING', isPickup: false, items: [DUS_LINE] }));

    expect(await screen.findByRole('button', { name: /Tugaskan/ })).toBeTruthy();
    expect(screen.queryByText('AMBIL SENDIRI')).toBeNull();
  });

  it('keeps the existing Walk-in badge for a counter pick-up, with no second badge', async () => {
    mountDetail(makeOrder({ status: 'COMPLETED', isWalkIn: true, items: [DUS_LINE] }));

    expect(await screen.findByText('Walk-in')).toBeTruthy();
    expect(screen.queryByText('AMBIL SENDIRI')).toBeNull();
    // And no handover panel: the till owns a counter sale's money.
    expect(screen.queryByText('Pembayaran belum tercatat')).toBeNull();
  });

  it('leaves a delivery alone: still advanced by hand, no handover panel', async () => {
    mountDetail(makeOrder({ status: 'CREATED', isPickup: false, items: [DUS_LINE] }));

    expect(await screen.findByRole('button', { name: /Lanjut ke/ })).toBeTruthy();
    expect(screen.queryByText('Serahkan pesanan')).toBeNull();
  });
});
