/*
 * The counter's "record the money for a sale that is already booked" leg, on its own.
 *
 * It started life inside the till page and is shared now: the till calls it after a counter sale,
 * and the order sheet calls it when a customer pays at the counter for an "ambil sendiri" order.
 * The till's own screen tests (counter-payment-retry) still cover it end to end; these pin the
 * contract the second caller leans on: which calls, in which order, with which bodies, and what
 * a retry may skip.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, get, post } };
});

import { ApiError } from '@/lib/api';
import { settleCounterPayment, type CounterSettlement } from '@/lib/counter-settle';
import { endpoints } from '@/lib/endpoints';

const sale = (over: Partial<CounterSettlement> = {}): CounterSettlement => ({
  order: { id: 'o-1', total: 20000, customerId: 'c-1' },
  method: 'CASH',
  cashReceived: 50000,
  paymentId: null,
  ...over,
});

const INITIATE_BODY = (method: string) => ({
  orderId: 'o-1',
  method,
  amount: 20000,
  customerId: 'c-1',
  depotId: 'depot-1',
});

const alreadyExists = () =>
  new ApiError(409, 'This order already has an active payment.', 'PAYMENT_ALREADY_EXISTS');

const page = (items: Array<{ id: string; status: string }>) => ({
  items,
  total: items.length,
  page: 1,
  limit: 20,
});

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});

describe('settleCounterPayment', () => {
  it('initiates the staff payment against the depot, then confirms it with the cash handed over', async () => {
    post.mockResolvedValueOnce({ id: 'pay-1' }).mockResolvedValueOnce({});
    const u = sale();

    await settleCounterPayment(u, 'depot-1');

    expect(post.mock.calls).toEqual([
      [endpoints.payments.initiateStaff, INITIATE_BODY('CASH'), true],
      [endpoints.payments.confirm('pay-1'), { cashReceived: 50000 }, true],
    ]);
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['QRIS', 'TRANSFER'] as const)(
    'confirms a %s payment with no body: no cash changed hands',
    async (method) => {
      post.mockResolvedValueOnce({ id: 'pay-2' }).mockResolvedValueOnce({});

      await settleCounterPayment(sale({ method }), 'depot-1');

      expect(post.mock.calls).toEqual([
        [endpoints.payments.initiateStaff, INITIATE_BODY(method), true],
        [endpoints.payments.confirm('pay-2'), undefined, true],
      ]);
    },
  );

  it('keeps the id initiate answered with on the object it was given', async () => {
    post.mockResolvedValueOnce({ id: 'pay-1' }).mockResolvedValueOnce({});
    const u = sale();

    await settleCounterPayment(u, 'depot-1');

    expect(u.paymentId).toBe('pay-1');
  });

  it('leaves the payment id set when confirm throws, so the retry skips initiate', async () => {
    post
      .mockResolvedValueOnce({ id: 'pay-1' })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({});
    const u = sale();

    await expect(settleCounterPayment(u, 'depot-1')).rejects.toThrow('offline');
    expect(u.paymentId).toBe('pay-1');

    await settleCounterPayment(u, 'depot-1');

    // One initiate in total: the second attempt only confirmed the row it already had.
    const urls = post.mock.calls.map((c) => c[0]);
    expect(urls).toEqual([
      endpoints.payments.initiateStaff,
      endpoints.payments.confirm('pay-1'),
      endpoints.payments.confirm('pay-1'),
    ]);
    expect(get).not.toHaveBeenCalled();
  });

  it('confirms the pending row the server already has when its first initiate landed unseen', async () => {
    post.mockRejectedValueOnce(alreadyExists()).mockResolvedValueOnce({});
    get.mockResolvedValueOnce(
      page([
        { id: 'pay-old', status: 'FAILED' },
        { id: 'pay-9', status: 'PENDING' },
      ]),
    );
    const u = sale();

    await settleCounterPayment(u, 'depot-1');

    expect(get).toHaveBeenCalledWith(endpoints.payments.forOrderStaff('o-1'), true);
    expect(post.mock.calls[1]).toEqual([
      endpoints.payments.confirm('pay-9'),
      { cashReceived: 50000 },
      true,
    ]);
    expect(u.paymentId).toBe('pay-9');
  });

  it('returns cleanly, confirming nothing, when the refusal is for a payment that is already PAID', async () => {
    post.mockRejectedValueOnce(alreadyExists());
    get.mockResolvedValueOnce(page([{ id: 'pay-3', status: 'PAID' }]));
    const u = sale();

    await expect(settleCounterPayment(u, 'depot-1')).resolves.toBeUndefined();

    // Only the refused initiate: someone else settled it, so there is nothing left to confirm.
    expect(post).toHaveBeenCalledTimes(1);
    expect(u.paymentId).toBeNull();
  });

  it('skips both the initiate and the read when it already holds a payment id', async () => {
    post.mockResolvedValueOnce({});

    await settleCounterPayment(sale({ paymentId: 'pay-5', method: 'QRIS' }), 'depot-1');

    expect(post.mock.calls).toEqual([[endpoints.payments.confirm('pay-5'), undefined, true]]);
    expect(get).not.toHaveBeenCalled();
  });

  it('rethrows an initiate failure that is not PAYMENT_ALREADY_EXISTS, with nothing confirmed', async () => {
    post.mockRejectedValueOnce(
      new ApiError(422, 'Depot has no QRIS.', 'PAYMENT_METHOD_UNAVAILABLE'),
    );
    const u = sale({ method: 'QRIS' });

    await expect(settleCounterPayment(u, 'depot-1')).rejects.toMatchObject({
      code: 'PAYMENT_METHOD_UNAVAILABLE',
    });

    expect(post).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(u.paymentId).toBeNull();
  });

  it('rethrows a network failure on initiate, so the caller keeps the retry', async () => {
    post.mockRejectedValueOnce(new Error('offline'));

    await expect(settleCounterPayment(sale(), 'depot-1')).rejects.toThrow('offline');
    expect(post).toHaveBeenCalledTimes(1);
  });
});
