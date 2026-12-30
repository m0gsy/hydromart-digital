export interface RefundRequestedAlert {
  paymentId: string;
  depotId: string | null;
  amount: number;
}

/**
 * Flow 6b (plan PR-6): a refund above the HQ threshold waits in the refund queue; crm wakes the
 * accounts holding `refundQueue` and, at a franchise depot, its owner. `depotId` is null only when the
 * order's depot could not be read. Never throws: the request is already stored.
 */
export interface RefundAlertPort {
  requested(alert: RefundRequestedAlert): Promise<void>;
}
