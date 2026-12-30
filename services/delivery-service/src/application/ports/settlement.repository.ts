import { SettlementStatus } from '../../domain/settlement';

export interface SettlementRecord {
  id: string;
  shiftId: string;
  driverId: string;
  depotId: string;
  status: SettlementStatus;
  orderIds: string[];
  expectedAmount: number;
  depositedAmount: number;
  variance: number;
  chargedToDriver: boolean;
  note: string | null;
  /** Who raised a shortfall charge still awaiting a second person's approval. */
  chargeRequestedBy: string | null;
  chargeRequestedAt: Date | null;
  verifiedBy: string | null;
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateSettlementData {
  shiftId: string;
  driverId: string;
  depotId: string;
  orderIds: string[];
  expectedAmount: number;
  depositedAmount: number;
  variance: number;
}

/** Fields a cashier's ruling writes. */
export interface ResolveSettlementPatch {
  status: SettlementStatus;
  chargedToDriver: boolean;
  note: string | null;
  verifiedBy: string;
  verifiedAt: Date;
}

export interface SettlementQuery {
  depotId: string;
  status?: SettlementStatus;
}

/** What a depot took in from courier COD in a window, for its daily close. */
export interface DepositedCod {
  /** Rupiah handed over and accepted. */
  depositedIdr: number;
  /** Rupiah the couriers were expected to hand over — the pair is what makes a gap visible. */
  expectedIdr: number;
  settlements: number;
}

/** What one courier's accepted deposits came to at a depot in a window (the closing report's "Per kurir"). */
export interface CourierDeposit {
  driverId: string;
  expectedIdr: number;
  depositedIdr: number;
  /** The sum of the courier's short settlements in the window, as a positive amount. */
  shortfallIdr: number;
  settlements: number;
}

/** One courier's charged COD shortfall total at a depot in a window (design 11c). */
export interface CourierShortfall {
  driverId: string;
  shortfallIdr: number;
}

export interface OperatorSettlementStats {
  operatorId: string;
  verifiedSettlements: number;
  varianceIdr: number;
}

export interface SettlementRepository {
  create(data: CreateSettlementData): Promise<SettlementRecord>;
  findById(id: string): Promise<SettlementRecord | null>;
  findByShift(shiftId: string): Promise<SettlementRecord | null>;
  /** A courier's settlement history, newest first. */
  listByDriver(driverId: string, limit: number): Promise<SettlementRecord[]>;
  /** Cashier queue: settlements at a depot, optionally filtered by status. */
  search(query: SettlementQuery): Promise<SettlementRecord[]>;
  /**
   * Charged COD shortfalls per courier at `depotId` whose settlement was created in
   * [from, to) — the amount to deduct from that courier's commission (design 11c). Only
   * settlements with chargedToDriver=true (a genuine, cashier-accepted shortfall) count.
   */
  chargedShortfallByDriver(depotId: string, from: Date, to: Date): Promise<CourierShortfall[]>;
  /**
   * COD a depot actually took in during [from, to) — the courier deposits a cashier
   * VERIFIED in that window, not the ones merely submitted. Feeds the depot's daily close:
   * money the depot has not accepted yet is not money the depot can close its books on.
   */
  depositedInWindow(depotId: string, from: Date, to: Date): Promise<DepositedCod>;
  /**
   * `depositedInWindow`, per courier: the same VERIFIED settlements keyed on `verifiedAt`, so
   * the couriers' rows add up to the depot's figure. A short settlement is never cancelled by a
   * surplus on another one.
   */
  depositedByCourier(depotId: string, from: Date, to: Date): Promise<CourierDeposit[]>;
  /**
   * HD-6 H2: the shortfalls and the surpluses of the settlements verified in [from, to), each
   * summed on its own (positive rupiah) so a shortfall never cancels a surplus.
   */
  varianceInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<{ shortfallIdr: number; surplusIdr: number }>;
  /** Verified settlements handled per operator at one depot in [from,to). */
  verifiedByOperatorInWindow(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<OperatorSettlementStats[]>;
  resolve(id: string, patch: ResolveSettlementPatch): Promise<SettlementRecord>;
  /** Park a shortfall charge for a second person (status unchanged). `note` replaces only if given. */
  /**
   * Claims the approval of a raised charge: only while a charge is pending, nobody else has
   * claimed it and the settlement can still be ruled on. False = someone else got there (or
   * it was rejected) and nothing may be pushed to payout.
   */
  claimChargeApproval(id: string, by: string): Promise<boolean>;
  /** Gives the claim back when the push to payout did not land, so a retry can take it. */
  releaseChargeApproval(id: string, by: string): Promise<void>;
  requestCharge(id: string, by: string, note: string | null): Promise<SettlementRecord>;
  /** A rejected charge: back to the queue, request cleared, `note` written as given. */
  clearChargeRequest(id: string, note: string | null): Promise<SettlementRecord>;
}
