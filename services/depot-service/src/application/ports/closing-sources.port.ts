import {
  CourierDeposit,
  MoneyRow,
  PendingClaim,
  PendingKasbon,
  SalesMeter,
  SalesNota,
} from '../../domain/closing';

/**
 * What the nightly closing report reads from the other services, each from the one that owns it.
 * The approved claims, approved kasbon and the rest of the money-out come from the cash book's
 * own port.
 *
 * Every read fails SOFT to `null`: the report then leaves that figure, and every total built on
 * it, unknown. Never an empty list on failure, because an empty list is a claim that there was
 * nothing.
 */
export interface ClosingSourcesPort {
  /** order-service: the business day's notas and meter reconciliation. Fails soft to `null`. */
  sales(depotId: string, date: string): Promise<{ notas: SalesNota[]; meter: SalesMeter } | null>;
  /** payment-service: money kept from payments paid in `[from, to)`, per order. Fails soft to `null`. */
  money(depotId: string, from: Date, to: Date): Promise<MoneyRow[] | null>;
  /** payment-service: what was refunded in `[from, to)`, per order. Fails soft to `null`. */
  refunds(depotId: string, from: Date, to: Date): Promise<{ orderId: string; refundedIdr: number }[] | null>;
  /** payout-service: expense claims still waiting for approval. Fails soft to `null`. */
  pendingClaims(depotId: string): Promise<{ items: PendingClaim[]; truncated: boolean } | null>;
  /** hr-service: kasbon requests still waiting for a decision. Fails soft to `null`. */
  pendingKasbon(depotId: string): Promise<{ items: PendingKasbon[]; truncated: boolean } | null>;
  /** customer-service: which of these buyers are active agen. Fails soft to `null`. */
  agenAmong(customerIds: readonly string[]): Promise<string[] | null>;
  /** delivery-service: each courier's COD settlements in `[from, to)`. Fails soft to `null`. */
  courierDeposits(depotId: string, from: Date, to: Date): Promise<CourierDeposit[] | null>;
  /** order-service: which of these depots have a live sale in `[from, to)`. Fails soft to `null`. */
  soldDepots(depotIds: readonly string[], from: Date, to: Date): Promise<string[] | null>;
}
