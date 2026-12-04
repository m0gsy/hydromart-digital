export type CourierDepositStatus = 'DEPOSITED' | 'AWAITING_DEPOSIT' | 'NONE';

/**
 * D1 follow-up: where one order's courier-held cash stands in the courier's deposit, read from
 * delivery-service. HQ may not release a refund of cash the courier still holds until a deposit
 * lists the order, or the cash leaves the deposit's expected total and nobody asks for it.
 *
 * Fails CLOSED (throws): if delivery-service cannot say, approving cannot be proven safe. A
 * deployment with the URL or key blank is disabled and answers NONE.
 */
export interface CourierDepositPort {
  statusFor(orderId: string): Promise<CourierDepositStatus>;
}
