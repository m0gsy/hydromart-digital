import { api, ApiError } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import type { Order, Page, Payment } from '@/lib/types';

/** What a buyer can settle with at the counter. */
export type CounterMethod = 'CASH' | 'QRIS' | 'TRANSFER';

/**
 * The money still owed on an order that is already booked: the till's unpaid-sale card, and the
 * order sheet's "terima pembayaran" block for an "ambil sendiri" order.
 *
 * `paymentId` is what makes a retry idempotent: once initiate has answered, the retry only
 * confirms — it never asks for a second row against the same order. `settleCounterPayment` writes
 * it as it learns it, so the caller keeps the SAME object between attempts.
 */
export type CounterSettlement = {
  order: Pick<Order, 'id' | 'total' | 'customerId'>;
  method: CounterMethod;
  cashReceived: number;
  paymentId?: string | null;
};

/**
 * K3.2: record the money for a sale that is already booked. Safe to call twice.
 *
 * Mutates `u.paymentId` as it learns it, so a throw still leaves the caller holding
 * whatever the failed attempt got as far as — that is what lets the retry skip a leg it
 * has already completed.
 *
 * Two ways initiate can be a no-op on retry, and they need different handling: it may
 * have answered (we kept the id), or it may have landed with its answer lost on the wire
 * (the server refuses the second one with PAYMENT_ALREADY_EXISTS, and the row it refuses
 * for is exactly the row to confirm). Confirming the existing row is what stops a retry
 * from booking the same money twice.
 */
export async function settleCounterPayment(u: CounterSettlement, depotId: string): Promise<void> {
  if (!u.paymentId) {
    try {
      const payment = await api.post<{ id: string }>(
        endpoints.payments.initiateStaff,
        {
          orderId: u.order.id,
          method: u.method,
          amount: u.order.total,
          customerId: u.order.customerId,
          // Names the drawer this money lands in. Without it the payment is depot-less and
          // the cashier's shift close would count this sale as never having happened.
          depotId,
        },
        true,
      );
      u.paymentId = payment.id;
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'PAYMENT_ALREADY_EXISTS')) throw e;
      const existing = await api.get<Page<Payment>>(
        endpoints.payments.forOrderStaff(u.order.id),
        true,
      );
      const pending = existing.items.find((p) => p.status === 'PENDING');
      // No pending row behind the refusal means the payment is already PAID — someone
      // else settled it. Rethrowing here would tell the cashier to keep trying; the
      // caller treats a clean return as settled, which is what actually happened.
      if (!pending) return;
      u.paymentId = pending.id;
    }
  }
  // Only a cash payment has change to work out. Sending cashReceived on a QRIS or
  // transfer would record a handover that never happened.
  await api.post(
    endpoints.payments.confirm(u.paymentId),
    u.method === 'CASH' ? { cashReceived: u.cashReceived } : undefined,
    true,
  );
}
