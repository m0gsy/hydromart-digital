import { ApprovedClaim, ApprovedKasbon, CollectedRow } from '../../domain/cash-day';

/**
 * The three things the cash book's day is made of, each read from the service that owns it.
 *
 * Every read fails SOFT to `null`: the screen then shows "—" for that figure and for the
 * totals that need it. Never an empty list on failure, because an empty list is a claim that
 * nothing was sold or nothing was spent.
 */
export interface CashDaySourcesPort {
  /** payment-service: money kept from payments paid in `[from, to)`, by channel and method. */
  collected(depotId: string, from: Date, to: Date): Promise<CollectedRow[] | null>;
  /** payout-service: expense claims approved in `[from, to)`. */
  approvedClaims(depotId: string, from: Date, to: Date): Promise<ApprovedClaim[] | null>;
  /** hr-service: kasbon approved in `[from, to)`. */
  approvedKasbon(depotId: string, from: Date, to: Date): Promise<ApprovedKasbon[] | null>;
}
