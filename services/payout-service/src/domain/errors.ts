import { DomainError, HTTP_STATUS } from '@hydromart/platform';

export class InsufficientBalanceError extends DomainError {
  readonly code = 'PAYOUT_INSUFFICIENT_BALANCE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(available: number, requested: number) {
    super(`Withdrawal of ${requested} exceeds available balance ${available}.`);
  }
}

export class WithdrawalBelowMinimumError extends DomainError {
  readonly code = 'PAYOUT_BELOW_MINIMUM';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(minimum: number) {
    super(`Minimum penarikan Rp${minimum.toLocaleString('id-ID')}.`);
  }
}

export class InvalidWithdrawalAmountError extends DomainError {
  readonly code = 'PAYOUT_INVALID_AMOUNT';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Withdrawal amount must be greater than zero.');
  }
}

/**
 * CA-2-63: an HQ release with nowhere to send the money.
 *
 * The debit leaves the owner's balance the moment a withdrawal is requested (B-8), so a
 * record whose destination is a placeholder is money gone with no answer to "where". HQ
 * either names the account or the owner has one on file from a previous cash-out; neither
 * is a reason to write "Rilis HQ" into the destination column and carry on.
 */
/** PYO-3: no verified destination on file, so there is nowhere this money may go. */
export class PayoutDestinationNotVerifiedError extends DomainError {
  readonly code = 'PAYOUT_DESTINATION_NOT_VERIFIED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Belum ada rekening tujuan yang terverifikasi. Daftarkan rekening dan tunggu verifikasi ' +
        'kantor pusat sebelum menarik saldo.',
    );
  }
}

/** PYO-3: the account is not waiting to be checked (already verified, or gone). */
export class BankAccountNotPendingError extends DomainError {
  readonly code = 'PAYOUT_BANK_ACCOUNT_NOT_PENDING';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Rekening ini tidak ditemukan atau sudah diputuskan.');
  }
}

/** PYO-2: an owner already has a release waiting for approval. */
export class ReleaseAlreadyRequestedError extends DomainError {
  readonly code = 'PAYOUT_RELEASE_ALREADY_REQUESTED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pencairan untuk pemilik ini sudah diajukan dan menunggu persetujuan.');
  }
}

/** PYO-2: the release request is gone or already decided. */
export class ReleaseRequestNotPendingError extends DomainError {
  readonly code = 'PAYOUT_RELEASE_NOT_PENDING';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pengajuan pencairan ini tidak ditemukan atau sudah diputuskan.');
  }
}

/** PYO-2: maker and checker must be two different people. */
export class ReleaseSelfApprovalError extends DomainError {
  readonly code = 'PAYOUT_RELEASE_SELF_APPROVAL';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('Pengaju pencairan tidak boleh menyetujui pengajuannya sendiri.');
  }
}

export class UnknownPayoutDestinationError extends DomainError {
  readonly code = 'PAYOUT_UNKNOWN_DESTINATION';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'No destination account for this owner: they have never cashed out, so HQ must name ' +
        'the bank account this release is going to.',
    );
  }
}

export class WithdrawalNotFoundError extends DomainError {
  readonly code = 'PAYOUT_WITHDRAWAL_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Withdrawal not found.');
  }
}

/**
 * PROCESSING is the only state a withdrawal can be settled from, and settling is what makes
 * PROCESSING a stage rather than a destination. `WithdrawalStatus` has had PAID and FAILED
 * since the first migration and nothing in the service ever wrote either, so every payout
 * ever requested — courier and franchise owner alike — is still PROCESSING while the money
 * has already left the balance.
 */
export class WithdrawalNotProcessingError extends DomainError {
  readonly code = 'PAYOUT_WITHDRAWAL_NOT_PROCESSING';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(status: string) {
    super(`Withdrawal is already ${status}; only a PROCESSING withdrawal can be settled.`);
  }
}

export class InvalidRevenueAmountError extends DomainError {
  readonly code = 'PAYOUT_INVALID_REVENUE_AMOUNT';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Order revenue amount must be greater than zero.');
  }
}

export class InvalidRevenueOwnersError extends DomainError {
  readonly code = 'PAYOUT_INVALID_REVENUE_OWNERS';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(reason: string) {
    super(`Order revenue owners are not valid: ${reason}.`);
  }
}

export class InvalidExpenseAmountError extends DomainError {
  readonly code = 'EXPENSE_INVALID_AMOUNT';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Expense claim amount must be greater than zero.');
  }
}

/** Shown as it is by the courier app, including builds whose form still lets a claim go without one. */
export class ExpenseReceiptRequiredError extends DomainError {
  readonly code = 'EXPENSE_RECEIPT_REQUIRED';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Foto struk wajib dilampirkan. Klaim tanpa struk tidak bisa diajukan.');
  }
}

export class ExpenseClaimNotFoundError extends DomainError {
  readonly code = 'EXPENSE_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Expense claim not found.');
  }
}

/** PYO-5: a MANAGER approving a claim above the ceiling; FINANCE decides these. */
export class ExpenseApprovalAboveLimitError extends DomainError {
  readonly code = 'EXPENSE_APPROVAL_ABOVE_LIMIT';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor(limit: number) {
    super(`Klaim di atas Rp${limit.toLocaleString('id-ID')} harus disetujui FINANCE.`);
  }
}

export class ExpenseClaimNotPendingError extends DomainError {
  readonly code = 'EXPENSE_NOT_PENDING';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Only a pending expense claim can be approved or rejected.');
  }
}

export class InvalidEarningRuleError extends DomainError {
  readonly code = 'EARNING_RULE_INVALID';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(
    message = 'Earning rule needs non-negative fares and a valid peak window (0 ≤ start < end ≤ 24).',
  ) {
    super(message);
  }
}

export class InvalidCommissionSchemeError extends DomainError {
  readonly code = 'COMMISSION_INVALID_SCHEME';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(message = 'Commission percentage must be between 0 and 100.') {
    super(message);
  }
}

/** A date-only effectiveDate that is not a real calendar day ("2026-02-30" would roll to 2 March). */
export class InvalidEffectiveDateError extends DomainError {
  readonly code = 'PAYOUT_INVALID_EFFECTIVE_DATE';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(value: string) {
    super(`effectiveDate ${value} is not a real calendar day`);
  }
}

/**
 * HD-23: franchise-owner ledger balances are bookkeeping, not a purse. Customers pay the
 * depot's own account and HQ collects its royalty only through the monthly partner bill, so
 * paying the ledger balance out would net the commission a second time (owner decision
 * 2026-11-26, "Tagihan saja").
 */
export class PayoutByPartnerBillError extends DomainError {
  readonly code = 'PAYOUT_BY_PARTNER_BILL';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Franchise balances are not paid out: payment to HQ goes through the monthly royalty bill.');
  }
}
