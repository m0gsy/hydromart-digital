export interface ExpenseClaimAlert {
  claimId: string;
  depotId: string | null;
  amount: number;
  category: string;
  /** More than an assistant supervisor may approve: a super admin has to hear of it too. */
  aboveAssistant: boolean;
}

/** What a reviewer decided, for the courier who filed the claim. */
export interface ExpenseClaimDecision {
  claimId: string;
  courierId: string;
  amount: number;
  category: string;
  approved: boolean;
  reason: string | null;
}

/**
 * Flow 6b (plan PR-6): a claim that did not approve itself waits for a reviewer; crm wakes the
 * accounts holding `expenseApprove`, and the courier hears what was decided. Never throws: the claim
 * is already stored.
 */
export interface ExpenseClaimAlertPort {
  submitted(alert: ExpenseClaimAlert): Promise<void>;
  decided(decision: ExpenseClaimDecision): Promise<void>;
}
