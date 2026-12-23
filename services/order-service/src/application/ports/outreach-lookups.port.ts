/** HD-18: the account behind a phone number, read without creating one (auth-service). THROWS when it cannot answer. */
export interface AccountByPhonePort {
  customerIdByPhone(phone: string): Promise<string | null>;
  /**
   * WhatsApp ordering: the same read, plus whether an order may be placed for that account (a
   * CUSTOMER that is ACTIVE or PENDING_VERIFICATION). An auth-service that does not say reads as
   * not orderable. THROWS when it cannot answer.
   */
  accountByPhone(phone: string): Promise<{ customerId: string | null; orderable: boolean }>;
}

export interface OrderPaymentRow {
  orderId: string;
  method: string;
  status: string;
  /**
   * PAY-1 (2026-12 audit): the payer uploaded a receipt, so money may have arrived whatever the
   * status says. A PENDING payment with one is waiting for staff, not abandoned.
   */
  hasProof: boolean;
}

/**
 * HD-18: the newest payment of each order (payment-service). THROWS when it cannot answer.
 * Any number of ids: the adapter splits them to what payment-service accepts per call.
 */
export interface PaymentsOfOrdersPort {
  latestByOrder(orderIds: string[]): Promise<Map<string, OrderPaymentRow>>;
}
