import { DomainError, HTTP_STATUS } from '@hydromart/platform';

/** DEP-10: the depot still has work in flight. `force` overrides it knowingly. */
export class DepotDeactivationBlockedError extends DomainError {
  readonly code = 'DEPOT_DEACTIVATION_BLOCKED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(blockers: string[]) {
    super(
      `Depot belum bisa dinonaktifkan, masih ada: ${blockers.join('; ')}. ` +
        'Selesaikan dulu, atau nonaktifkan paksa (force) kalau memang disengaja.',
    );
  }
}

/** A franchise owner opens again what an owner closed, not what head office closed. */
export class DepotClosedByHeadOfficeError extends DomainError {
  readonly code = 'DEPOT_CLOSED_BY_HEAD_OFFICE';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('Depot ini ditutup oleh kantor pusat. Hubungi kantor pusat untuk membukanya lagi.');
  }
}

export class DepotNotFoundError extends DomainError {
  readonly code = 'DEPOT_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Depot not found.');
  }
}

/* ---------- Cashier shift ---------- */

/** The cash a closing shift is measured against could not be read. Never guess it. */
export class CashTotalUnavailableError extends DomainError {
  readonly code = 'SHIFT_CASH_TOTAL_UNAVAILABLE';
  // 422, matching how an unreachable promo-service already rejects a checkout: the caller
  // asked for something that cannot be honoured right now, and must not retry blindly.
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Cash taken this shift cannot be read right now, so the shift cannot be closed. Try again shortly.',
    );
  }
}

export class ShiftAlreadyOpenError extends DomainError {
  readonly code = 'SHIFT_ALREADY_OPEN';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('You already have an open shift at this depot. Close it before opening another.');
  }
}

export class ShiftNotFoundError extends DomainError {
  readonly code = 'SHIFT_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Shift not found.');
  }
}

export class ShiftAlreadyClosedError extends DomainError {
  readonly code = 'SHIFT_ALREADY_CLOSED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This shift is already closed.');
  }
}

/** A shift belongs to the cashier who opened it — nobody else counts their drawer. */
export class LiabilityNotOutstandingError extends DomainError {
  readonly code = 'LIABILITY_NOT_OUTSTANDING';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Shift ini tidak punya tanggungan yang belum diselesaikan.');
  }
}

export class ShiftNotYoursError extends DomainError {
  readonly code = 'SHIFT_NOT_YOURS';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('This shift belongs to another cashier.');
  }
}

export class DuplicateDepotCodeError extends DomainError {
  readonly code = 'DEPOT_CODE_TAKEN';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('A depot with this code already exists.');
  }
}

/**
 * A WARALABA depot without an owner is invisible to the whole money path: order-service
 * credits SALE_SETTLEMENT/COMMISSION to `Depot.ownerId`, so a null owner means the depot's
 * revenue is never booked for anyone and HQ commission is never taken. Company-owned (HKP)
 * depots have no owner by design and are unaffected.
 */
/**
 * Owner decision 2026-11-21: who owns a depot does not change while franchise revenue for its
 * orders is still owed — a retried credit could pay the new owner for a sale made before.
 */
export class OwnershipChangeRevenuePendingError extends DomainError {
  readonly code = 'DEPOT_OWNERSHIP_REVENUE_PENDING';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(pending: number) {
    super(
      `Masih ada ${pending} pendapatan depot ini yang belum dibukukan. ` +
        'Ubah kepemilikan lagi setelah selesai dibukukan, biasanya beberapa menit.',
    );
  }
}

export class FranchiseOwnerRequiredError extends DomainError {
  readonly code = 'FRANCHISE_OWNER_REQUIRED';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('A franchise (WARALABA) depot must have an owner.');
  }
}

/** F3: the depot's operating hours or closure dates are not a schedule the ordering engine can read. */
export class InvalidDepotScheduleError extends DomainError {
  readonly code = 'INVALID_DEPOT_SCHEDULE';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(message: string) {
    super(message);
  }
}

/** The owner set of a franchise depot is not one revenue can be split against. */
export class InvalidOwnerSharesError extends DomainError {
  readonly code = 'INVALID_OWNER_SHARES';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(message: string) {
    super(message);
  }
}

export class InventoryItemNotFoundError extends DomainError {
  readonly code = 'INVENTORY_ITEM_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Inventory item not found.');
  }
}

export class DuplicateInventoryLineError extends DomainError {
  readonly code = 'INVENTORY_LINE_EXISTS';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('A stock line for this item already exists in the depot.');
  }
}

export class CatalogProductNotFoundError extends DomainError {
  readonly code = 'INVENTORY_CATALOG_PRODUCT_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('That product is not in the catalog (or is no longer active).');
  }
}

export class InventoryLineNotEmptyError extends DomainError {
  readonly code = 'INVENTORY_LINE_NOT_EMPTY';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Count the line down to zero before deleting it; stock on hand is not paperwork.');
  }
}

export class InventoryLineHasSalesError extends DomainError {
  readonly code = 'INVENTORY_LINE_HAS_SALES';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This line has recorded sales — hide the product instead, its ledger is history.');
  }
}

export class ProductLineRequiresProductError extends DomainError {
  readonly code = 'INVENTORY_PRODUCT_REQUIRED';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('A PRODUK stock line requires a productId; raw stock lines must not set one.');
  }
}

/**
 * A return would hand back more empties — or refund more deposit — than the depot
 * ever issued/held. Accepting it silently inflates `depositRefunded` far beyond
 * `depositHeld` (a real money leak) while the `Math.max(0, …)` clamp on the
 * outstanding rollup hides the discrepancy.
 */
/**
 * D10: the subscription engine refused, or could not be reached, when depot staff tried to
 * create a plan for a customer.
 *
 * Fails CLOSED on purpose. A depot row saved without its engine subscription is exactly
 * what D10 removes — a plan the console shows and nothing runs — so the operator is told
 * while they are still on the screen. The engine's own words travel through when it has
 * them: "this customer has no saved address" is something an operator can act on.
 */
/**
 * D10: the depot console offers DAILY and EVERY_3_DAYS; the subscription engine has never
 * had either.
 *
 * That difference was invisible while nothing ran these plans at all — an operator could
 * pick "harian" and the system would simply never deliver, silently, forever. Connecting
 * the engine turns it into a refusal at the moment of creation, which is the first time
 * anybody could have been told.
 */
export class CadenceNotSupportedError extends DomainError {
  readonly code = 'SUBSCRIPTION_CADENCE_NOT_SUPPORTED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(cadence: string) {
    super(
      `Kadens ${cadence} belum didukung mesin langganan. Pilih mingguan, dua mingguan, atau bulanan.`,
    );
  }
}

export class EngineUnavailableError extends DomainError {
  readonly code = 'SUBSCRIPTION_ENGINE_UNAVAILABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(reason: string) {
    super(`Langganan tidak bisa dibuat: ${reason}`);
  }
}

export class GallonOverReturnError extends DomainError {
  readonly code = 'GALLON_OVER_RETURN';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  /**
   * I2: `scope` is what the balance was measured against. It used to always be the depot,
   * because the cap always was — and an operator told "this depot still holds 0" while the
   * depot plainly held plenty had no way to guess the real reason was that THIS customer
   * holds none.
   */
  constructor(
    kind: 'gallons' | 'deposit',
    requested: number,
    remaining: number,
    scope: 'depot' | 'customer' = 'depot',
  ) {
    const whose = scope === 'customer' ? 'this customer' : 'this depot';
    super(
      kind === 'gallons'
        ? `Return exceeds the empties ${whose} has outstanding (returning ${requested}, ${remaining} outstanding).`
        : `Deposit refund exceeds the deposit ${whose} still holds (refunding ${requested}, ${remaining} held).`,
    );
  }
}

export class NegativeStockError extends DomainError {
  readonly code = 'INVENTORY_NEGATIVE_STOCK';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Adjustment would drive stock below zero.');
  }
}

export class InventoryQuantityOutOfRangeError extends DomainError {
  readonly code = 'INVENTORY_QUANTITY_OUT_OF_RANGE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Stock quantity exceeds the supported range. Check the entered quantity.');
  }
}

/** A reservation was requested for more units than a stocked line has available. */
export class InsufficientStockError extends DomainError {
  readonly code = 'INVENTORY_INSUFFICIENT_STOCK';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(shortfalls: { productId: string; requested: number; available: number }[]) {
    const detail = shortfalls
      .map((s) => `${s.productId} (need ${s.requested}, have ${s.available})`)
      .join(', ');
    super(`Insufficient stock at the fulfilling depot: ${detail}.`);
  }
}

/**
 * Two reserves of one order took back the same released hold at once. The first one's hold
 * stands; this one wrote nothing, so its caller retries or answers with the first.
 */
export class ReservationChangedError extends DomainError {
  readonly code = 'INVENTORY_RESERVATION_CHANGED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('The stock hold for this order changed while it was being placed. Try again.');
  }
}

/** CA-2-54: the transfer exists, but not in a state this act applies to. */
export class TransferNotPendingError extends DomainError {
  readonly code = 'TRANSFER_NOT_PENDING';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Transfer ini sudah diterima atau dibatalkan.');
  }
}

/** CA-2-54: a depot cannot send stock to itself. */
export class TransferSameDepotError extends DomainError {
  readonly code = 'TRANSFER_SAME_DEPOT';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Depot asal dan tujuan sama.');
  }
}

export class TransferNotFoundError extends DomainError {
  readonly code = 'TRANSFER_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Transfer tidak ditemukan.');
  }
}

export class PricingRuleNotFoundError extends DomainError {
  readonly code = 'PRICING_RULE_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Pricing rule not found.');
  }
}

export class InvalidPricingWindowError extends DomainError {
  readonly code = 'INVALID_PRICING_WINDOW';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(message = 'Invalid pricing rule window.') {
    super(message);
  }
}

export class FranchiseApplicationNotFoundError extends DomainError {
  readonly code = 'FRANCHISE_APPLICATION_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Franchise application not found.');
  }
}

/** Approve/reject or edit attempted on an already-decided (APPROVED/REJECTED) application. */
export class ApplicationAlreadyDecidedError extends DomainError {
  readonly code = 'FRANCHISE_APPLICATION_DECIDED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This application has already been approved or rejected.');
  }
}

/** PATCH tried to set APPROVED/REJECTED — those go through the approve/reject actions. */
export class InvalidApplicationStageError extends DomainError {
  readonly code = 'FRANCHISE_APPLICATION_STAGE_NOT_EDITABLE';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Approve or reject an application with its own action, not by editing the stage.');
  }
}

export class IncidentNotFoundError extends DomainError {
  readonly code = 'INCIDENT_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Incident not found.');
  }
}

export class ApprovalNotFoundError extends DomainError {
  readonly code = 'APPROVAL_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Approval item not found.');
  }
}

/** Decide attempted on an already-terminal (APPROVED/REJECTED) approval item. */
export class ApprovalAlreadyDecidedError extends DomainError {
  readonly code = 'APPROVAL_ALREADY_DECIDED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This approval item has already been approved or rejected.');
  }
}

/**
 * The account that raised an approval item tried to decide it (CA-2-20, owner decision D7).
 *
 * FORBIDDEN, not CONFLICT: the item is perfectly decidable, just not by this person. It
 * stays PENDING in the queue so the level above — another `approvals` holder, and above the
 * depot manager that is the superuser — decides it instead. That is the escalation: nothing
 * is thrown away, one signature is refused.
 */
export class ApprovalSelfDecideError extends DomainError {
  readonly code = 'APPROVAL_SELF_DECIDE';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('Pengaju tidak boleh memutuskan pengajuannya sendiri — teruskan ke atasan.');
  }
}

export class SupplierNotFoundError extends DomainError {
  readonly code = 'SUPPLIER_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Supplier not found.');
  }
}

/**
 * CA-2-64: a supplier named by a purchase order cannot be deleted.
 *
 * The PO snapshots `supplierName` so its history survives either way, but a live PO whose
 * `supplierId` points at nothing is a broken row, and "remove the vendor" is never worth
 * that. Renaming is always available and is what the mistake usually calls for.
 */
export class SupplierInUseError extends DomainError {
  readonly code = 'SUPPLIER_IN_USE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(readonly purchaseOrders: number) {
    super(
      `This supplier is named by ${purchaseOrders} purchase order(s) and cannot be deleted. ` +
        'Correct its details instead.',
    );
  }
}

export class DuplicateSupplierCodeError extends DomainError {
  readonly code = 'SUPPLIER_CODE_TAKEN';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('A supplier with this code already exists at this depot.');
  }
}

export class PurchaseOrderNotFoundError extends DomainError {
  readonly code = 'PURCHASE_ORDER_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Purchase order not found.');
  }
}

/** send/receive attempted from a status that does not allow it (DRAFT→SENT→RECEIVED only). */
export class InvalidPurchaseOrderTransitionError extends DomainError {
  readonly code = 'PURCHASE_ORDER_INVALID_TRANSITION';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(message = 'This purchase order cannot make that transition.') {
    super(message);
  }
}

export class PriceOverrideProposalNotFoundError extends DomainError {
  readonly code = 'PRICE_OVERRIDE_PROPOSAL_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Price-override proposal not found.');
  }
}

/** Approve/reject attempted on an already-decided (APPROVED/REJECTED) proposal. */
export class PriceOverrideProposalDecidedError extends DomainError {
  readonly code = 'PRICE_OVERRIDE_PROPOSAL_DECIDED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This price-override proposal has already been approved or rejected.');
  }
}

/**
 * M18-15: the proposer tried to approve their own above-threshold override. The
 * proposal stays PENDING so HQ still decides it — nothing is lost, only self-service.
 */
export class PriceOverrideSelfApprovalError extends DomainError {
  readonly code = 'PRICE_OVERRIDE_SELF_APPROVAL';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super(
      'Usulan ini Anda sendiri yang mengajukan dan nilainya di atas batas auto-pass. Persetujuan harus dari HQ.',
    );
  }
}

/**
 * CA-2-39: the refund a dispute resolution asked for could not be queued.
 *
 * Fail-closed on purpose. A dispute marked RESOLVED/REFUND against an order nobody could
 * find, or a payment nobody could refund, is exactly the state this row is about — a
 * decision recorded and never carried out. The manager is told while they are still on the
 * screen, with the reason the other service gave.
 */
/** CA-2-22: the cashbook entry a correction points at does not exist. */
export class CashbookEntryNotFoundError extends DomainError {
  readonly code = 'CASHBOOK_ENTRY_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Entri kas tidak ditemukan.');
  }
}

/**
 * CA-2-22: this entry has already been corrected.
 *
 * One entry reverses exactly once. A second correction — a retried request, or two
 * operators pressing the button together — would leave the book wrong in the OTHER
 * direction, which is the same bug with a minus sign.
 */
export class CashbookAlreadyReversedError extends DomainError {
  readonly code = 'CASHBOOK_ALREADY_REVERSED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Entri ini sudah dikoreksi.');
  }
}

/**
 * CA-2-22: a reversal cannot itself be reversed.
 *
 * Undoing a correction is posting the original again, which the ordinary record path
 * already does. Allowing chains would make the book a puzzle: three entries where two
 * would do, and no reader able to say which one is live.
 */
export class CashbookCannotReverseReversalError extends DomainError {
  readonly code = 'CASHBOOK_CANNOT_REVERSE_REVERSAL';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Koreksi tidak bisa dikoreksi lagi — catat entri baru bila perlu.');
  }
}

export class DisputeRefundUnavailableError extends DomainError {
  readonly code = 'DISPUTE_REFUND_UNAVAILABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(reason: string) {
    super(`Refund tidak bisa diminta: ${reason}`);
  }
}

export class DisputeNotFoundError extends DomainError {
  readonly code = 'DISPUTE_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Order dispute not found.');
  }
}

/** Resolve/reject attempted on an already-terminal (RESOLVED/REJECTED) dispute. */
export class DisputeAlreadyResolvedError extends DomainError {
  readonly code = 'DISPUTE_ALREADY_RESOLVED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This dispute has already been resolved or rejected.');
  }
}

export class MaintenanceItemNotFoundError extends DomainError {
  readonly code = 'MAINTENANCE_ITEM_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Maintenance item not found.');
  }
}

export class MaintenanceIntervalRequiredError extends DomainError {
  readonly code = 'MAINTENANCE_INTERVAL_REQUIRED';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Isi interval hari, batas volume air (m3), atau keduanya.');
  }
}

export class MaintenanceNextDueWithoutIntervalError extends DomainError {
  readonly code = 'MAINTENANCE_NEXT_DUE_WITHOUT_INTERVAL';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Tanggal servis berikutnya hanya bisa diisi bersama interval hari.');
  }
}

export class WholesaleTierNotFoundError extends DomainError {
  readonly code = 'WHOLESALE_TIER_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Wholesale tier not found.');
  }
}

export class SubscriptionNotFoundError extends DomainError {
  readonly code = 'SUBSCRIPTION_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Subscription not found.');
  }
}

export class HuddleNoteNotFoundError extends DomainError {
  readonly code = 'HUDDLE_NOTE_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Huddle note not found.');
  }
}

export class HandoverNotFoundError extends DomainError {
  readonly code = 'HANDOVER_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Shift handover not found.');
  }
}

/**
 * The operational report's window covers more rows than one response may materialise
 * (audit H-44). Truncating it silently would hand a depot a day-book that omits part of
 * its own sales, so the range is refused instead.
 */
export class ReportRangeTooLargeError extends DomainError {
  readonly code = 'DEPOT_REPORT_RANGE_TOO_LARGE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(maxRows: number) {
    super(`This range covers more than ${maxRows} rows. Narrow the date range.`);
  }
}

/* ---------- Legal entities (HD-5) ---------- */

export class LegalEntityNotFoundError extends DomainError {
  readonly code = 'LEGAL_ENTITY_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Badan hukum tidak ditemukan.');
  }
}

/** Two rows for one company would split every report by legal entity in two. */
export class DuplicateLegalEntityNameError extends DomainError {
  readonly code = 'LEGAL_ENTITY_NAME_TAKEN';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Sudah ada badan hukum dengan nama ini.');
  }
}

/** A switched-off entity keeps its history but takes no new depot or employee. */
export class LegalEntityInactiveError extends DomainError {
  readonly code = 'LEGAL_ENTITY_INACTIVE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Badan hukum ini nonaktif. Aktifkan dulu, atau pilih badan hukum lain.');
  }
}

/** HD-23: only the franchisor's account is ever paid into, so no other kind may carry one. */
export class LegalEntityBankAccountNotAllowedError extends DomainError {
  readonly code = 'LEGAL_ENTITY_BANK_ACCOUNT_FRANCHISOR_ONLY';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Rekening resmi hanya diisi untuk badan hukum pewaralaba (FRANCHISOR).');
  }
}

/** A dated change point that is not (any more) there. */
export class DepotLegalEntityPointNotFoundError extends DomainError {
  readonly code = 'DEPOT_LEGAL_ENTITY_POINT_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Riwayat badan hukum depot ini tidak ditemukan.');
  }
}

/**
 * A grant to a role the AI web cannot be signed in with, or does not know: CUSTOMER never gets a
 * handoff, SUPER_ADMIN already reads every entity, and an unknown key would wait for whoever
 * later creates a custom role under that name.
 */
export class LegalEntityRoleNotGrantableError extends DomainError {
  readonly code = 'LEGAL_ENTITY_ROLE_NOT_GRANTABLE';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(roleKey: string) {
    super(`Peran ${roleKey} tidak bisa diberi akses badan hukum di web AI.`);
  }
}

/** HD-17: an AI suggestion id was already used for a different draft. The same id means the same draft. */
export class AiSuggestionReusedError extends DomainError {
  readonly code = 'AI_SUGGESTION_REUSED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This X-AI-Suggestion-Id already made a different draft.');
  }
}

/* ---------- Visit templates (HD-15B) ---------- */

export class VisitTemplateNotFoundError extends DomainError {
  readonly code = 'VISIT_TEMPLATE_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Template kunjungan tidak ditemukan.');
  }
}

/* ---------- Supervisor visits (HD-15B PR-4) ---------- */

export class VisitNotFoundError extends DomainError {
  readonly code = 'VISIT_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Kunjungan tidak ditemukan.');
  }
}

export class VisitItemNotFoundError extends DomainError {
  readonly code = 'VISIT_ITEM_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Butir kunjungan tidak ditemukan.');
  }
}

/** The supervisor already has a visit open at this depot; the id lets the app resume it. */
export class VisitAlreadyOpenError extends DomainError {
  readonly code = 'VISIT_ALREADY_OPEN';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(readonly visitId: string) {
    super(`Kunjungan di depot ini masih berjalan (id ${visitId}). Lanjutkan atau selesaikan dulu.`);
  }
}

export class VisitDepotClosedError extends DomainError {
  readonly code = 'VISIT_DEPOT_CLOSED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Depot ini sudah tidak aktif, jadi tidak bisa dikunjungi.');
  }
}

/** Check-in refused: the phone sent no usable accuracy, so the "Perkiraan" rule cannot be applied. */
export class VisitAccuracyMissingError extends DomainError {
  readonly code = 'VISIT_ACCURACY_MISSING';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super(
      'Akurasi lokasi HP tidak terbaca, jadi kunjungan tidak bisa dimulai. ' +
        'Di izin lokasi aplikasi pilih "Tepat" (bukan "Perkiraan"), nyalakan GPS, tunggu sebentar, lalu coba lagi.',
    );
  }
}

/** Check-in refused: the phone is not inside the depot's visit area. The text is the guidance. */
export class VisitOutsideAreaError extends DomainError {
  readonly code = 'VISIT_OUTSIDE_AREA';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor(message: string) {
    super(message);
  }
}

/** The depot has no map point, so there is nothing to check in against. */
export class VisitNoLocationError extends DomainError {
  readonly code = 'VISIT_DEPOT_NO_LOCATION';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Depot ini belum punya titik lokasi. Minta HQ mengisinya.');
  }
}

export class VisitPhotoNotConfiguredError extends DomainError {
  readonly code = 'VISIT_PHOTO_NOT_CONFIGURED';
  readonly status = HTTP_STATUS.SERVICE_UNAVAILABLE;
  constructor() {
    super('Penyimpanan foto kunjungan belum disiapkan');
  }
}

export class VisitUploadLimitError extends DomainError {
  readonly code = 'VISIT_UPLOAD_LIMIT';
  readonly status = HTTP_STATUS.TOO_MANY;
  constructor() {
    super('Terlalu banyak foto untuk kunjungan ini. Pakai foto yang sudah diunggah atau selesaikan kunjungan.');
  }
}

export class VisitNotYoursError extends DomainError {
  readonly code = 'VISIT_NOT_YOURS';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor() {
    super('Kunjungan ini dilakukan supervisor lain.');
  }
}

export class VisitClosedError extends DomainError {
  readonly code = 'VISIT_CLOSED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Kunjungan ini sudah selesai dan tidak bisa diubah.');
  }
}

export class VisitIncompleteError extends DomainError {
  readonly code = 'VISIT_INCOMPLETE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor(pending: number) {
    super(`Masih ada ${pending} butir yang belum dijawab. Jawab semuanya sebelum menyelesaikan.`);
  }
}

/** A finding without what it needs (note, this visit's photo, a deadline inside the window). */
export class InvalidFindingError extends DomainError {
  readonly code = 'VISIT_FINDING_INVALID';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(message: string) {
    super(message);
  }
}

export class VisitPhotoUnavailableError extends DomainError {
  readonly code = 'VISIT_PHOTO_UNAVAILABLE';
  readonly status = HTTP_STATUS.SERVICE_UNAVAILABLE;
  constructor() {
    super('Penyimpanan foto sedang tidak tersedia. Coba lagi sebentar lagi.');
  }
}

/* ---------- Depot drafts from the AI web CRM (HD-21) ---------- */

/** D1: not all four checklist items are VERIFIED. */
export class ChecklistIncompleteError extends DomainError {
  readonly code = 'CHECKLIST_INCOMPLETE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(readonly items: readonly string[]) {
    super('Daftar periksa calon mitra belum lengkap: semua butir harus terverifikasi.');
    this.details = { items };
  }
}

/** D1: the agreement was signed before 14 calendar days after the prospectus. */
export class CoolingOffNotMetError extends DomainError {
  readonly code = 'COOLING_OFF_NOT_MET';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(readonly earliestOn: string) {
    super(`Perjanjian baru boleh ditandatangani mulai ${earliestOn} (14 hari setelah prospektus diserahkan).`);
    this.details = { earliestOn };
  }
}

/** The agreement or prospectus date does not add up (a future signing, or the order swapped). */
export class InvalidDraftDatesError extends DomainError {
  readonly code = 'INVALID_DRAFT_DATES';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor(message: string) {
    super(message);
  }
}

/** The prospect already has a pending draft with different content. */
export class DraftConflictError extends DomainError {
  readonly code = 'DRAFT_CONFLICT';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Calon mitra ini sudah punya draf depot dengan isi yang berbeda.');
  }
}

/** HQ's activate or reject on a draft that is not DRAFT any more (decided already, perhaps a second ago). */
export class DepotDraftNotOpenError extends DomainError {
  readonly code = 'DEPOT_DRAFT_NOT_OPEN';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Draf depot ini sudah diputuskan; muat ulang halaman.');
  }
}

/** Activation hit a unique clash that is not the depot code: somebody wrote the same thing a moment ago. */
export class DepotDraftConflictError extends DomainError {
  readonly code = 'DEPOT_DRAFT_CONFLICT';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Draf depot bentrok dengan perubahan lain yang baru saja masuk; muat ulang halaman.');
  }
}

/** A CRM draft always becomes a franchise (WARALABA) depot. */
export class DraftNotFranchiseError extends DomainError {
  readonly code = 'DEPOT_DRAFT_NOT_FRANCHISE';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('Draf dari CRM calon mitra selalu menjadi depot waralaba (WARALABA).');
  }
}

/** Two writers on one rejected draft kept colliding: nobody is wrong, the caller may retry. */
export class DraftBusyError extends DomainError {
  readonly code = 'DRAFT_BUSY';
  readonly status = HTTP_STATUS.SERVICE_UNAVAILABLE;
  constructor() {
    super('Draf depot sedang diubah pihak lain; coba lagi sebentar lagi.');
  }
}

/** The prospect is already a depot; the ids let the CRM link to it. */
export class AlreadyOnboardedError extends DomainError {
  readonly code = 'ALREADY_ONBOARDED';
  readonly status = HTTP_STATUS.CONFLICT;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(depotId: string | null, depotCode: string | null) {
    super('Calon mitra ini sudah menjadi depot.');
    this.details = { depotId, depotCode };
  }
}

export class DepotDraftNotFoundError extends DomainError {
  readonly code = 'DEPOT_DRAFT_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Draf depot untuk calon mitra ini tidak ditemukan.');
  }
}

/* ---------- Quality hold (HD-14) ---------- */

export class QualityHoldAlreadyActiveError extends DomainError {
  readonly code = 'QUALITY_HOLD_ALREADY_ACTIVE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Depot ini sudah berstatus quality hold.');
  }
}

export class QualityHoldNotActiveError extends DomainError {
  readonly code = 'QUALITY_HOLD_NOT_ACTIVE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Depot ini tidak sedang quality hold.');
  }
}

/** Ending needs a PASS lab test of this depot, taken on or after the day the hold started. */
export class QualityHoldRetestRequiredError extends DomainError {
  readonly code = 'QUALITY_HOLD_RETEST_REQUIRED';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Quality hold hanya bisa diakhiri dengan hasil uji lab LULUS depot ini yang diambil pada atau setelah hari hold dimulai.');
  }
}

export class LabTestDatesError extends DomainError {
  readonly code = 'LAB_TEST_DATES_INVALID';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Tanggal tidak valid, atau tanggal hasil uji sebelum tanggal pengambilan sampel.');
  }
}
