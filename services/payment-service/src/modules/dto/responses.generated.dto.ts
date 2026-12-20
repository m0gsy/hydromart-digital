// GENERATED (audit D-6) — mirrors of the shapes these routes already return.
// Regenerate rather than hand-edit: the point is that the documented schema cannot
// drift from the response. No field is added, removed or renamed here.
import { ApiProperty } from '@nestjs/swagger';

/** Mirrors `PaymentRecord` exactly — generated for audit D-6, no field added or removed. */
export class PaymentResponseDto {
  @ApiProperty({ type: String })
  id!: string;
  @ApiProperty({ type: String })
  orderId!: string;
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ enum: ['CASH', 'TRANSFER', 'QRIS', 'EWALLET', 'VA'] })
  method!: string;
  @ApiProperty({ enum: ['PENDING', 'PAID', 'FAILED', 'REFUNDED', 'CANCELLED'] })
  status!: string;
  @ApiProperty({ type: Number })
  amount!: number;
  @ApiProperty({ type: String, nullable: true })
  reference!: string | null;
  @ApiProperty({ type: String, nullable: true })
  instruction!: string | null;
  @ApiProperty({ type: String, nullable: true })
  proofUrl!: string | null;
  @ApiProperty({ type: String, nullable: true })
  gatewayData!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  paidAt!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  failedAt!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  refundedAt!: string | null;
  @ApiProperty({ type: String, nullable: true })
  refundReason!: string | null;
  @ApiProperty({ type: String, nullable: true })
  refundRequestedBy!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  refundDueAt!: string | null;
  @ApiProperty({ type: Number, nullable: true })
  refundedAmount!: number | null;
  @ApiProperty({ enum: ['NONE', 'PENDING', 'APPROVED', 'REJECTED'] })
  refundApproval!: string;
  @ApiProperty({ type: Number, nullable: true })
  cashReceived!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  changeGiven!: number | null;
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

/** Mirrors `CashCollectedSummary` exactly — generated for audit D-6, no field added or removed. */
export class CashCollectedResponseDto {
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: Number })
  count!: number;
}

/** Mirrors `OrderCashRow` exactly — generated for audit D-6, no field added or removed. */
export class OrderCashRowResponseDto {
  @ApiProperty({ type: String })
  orderId!: string;
  @ApiProperty({ type: Number })
  amountIdr!: number;
}

/** Mirrors `cashCollectedByOrder` exactly — generated for audit D-6, no field added or removed. */
export class CashByOrderResponseDto {
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: Number })
  count!: number;
  @ApiProperty({ type: [OrderCashRowResponseDto] })
  byOrder!: OrderCashRowResponseDto[];
}

/** Mirrors `UnsettledMethodAggregate` exactly — generated for audit D-6, no field added or removed. */
export class UnsettledMethodAggregateResponseDto {
  @ApiProperty({ enum: ['CASH', 'TRANSFER', 'QRIS', 'EWALLET', 'VA'] })
  method!: string;
  @ApiProperty({ type: Number })
  amount!: number;
  @ApiProperty({ type: Number })
  count!: number;
}

/** One method's unsettled money by age bucket. Mirrors `UnsettledAging['rows'][number]`. */
export class UnsettledAgingRowResponseDto {
  @ApiProperty({ enum: ['CASH', 'TRANSFER', 'QRIS', 'EWALLET', 'VA'] })
  method!: string;
  @ApiProperty({ type: [Number], description: 'Rupiah per bucket, in the order of `buckets`.' })
  amounts!: number[];
  @ApiProperty({ type: [Number], description: 'Payments per bucket, in the order of `buckets`.' })
  counts!: number[];
}

/** Mirrors `UnsettledAging` exactly. */
export class UnsettledAgingResponseDto {
  @ApiProperty({ type: String })
  asOf!: string;
  @ApiProperty({ type: [String], example: ['0-1', '2-3', '4-7', '8+'] })
  buckets!: string[];
  @ApiProperty({ type: [UnsettledAgingRowResponseDto] })
  rows!: UnsettledAgingRowResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class WebhookResponseDto {
  @ApiProperty({ type: Boolean })
  handled!: boolean;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class Webhook2ResponseDto {
  @ApiProperty({ type: Boolean })
  handled!: boolean;
}

/** Mirrors `Page<PaymentRecord>` — the paged envelope this route already returns. */
export class RefundQueueRowResponseDto extends PaymentResponseDto {
  /** §G-3: the order's HM-… number, resolved from order-service. Null when unresolved. */
  @ApiProperty({ type: String, nullable: true })
  orderNumber!: string | null;

  /** Who filed the refund, by name (the masked phone for an account with no name). Null for a system request. */
  @ApiProperty({ type: String, nullable: true })
  refundRequestedByName!: string | null;

  /**
   * CA-2-34: the order's status. `CANCELLED` (or null, meaning unreadable) is why the
   * console must not offer to REJECT the refund — a cancelled order that was paid gets
   * its money back.
   */
  @ApiProperty({ type: String, nullable: true })
  orderStatus!: string | null;
}

/** The refund queue's page — same envelope, rows carrying the order number. */
export class PagedRefundQueueResponseDto {
  @ApiProperty({ type: [RefundQueueRowResponseDto] })
  items!: RefundQueueRowResponseDto[];
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: Number })
  page!: number;
  @ApiProperty({ type: Number })
  limit!: number;
  @ApiProperty({ type: Number })
  totalPages!: number;
}

export class PagedPaymentResponseDto {
  @ApiProperty({ type: [PaymentResponseDto] })
  items!: PaymentResponseDto[];
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: Number })
  page!: number;
  @ApiProperty({ type: Number })
  limit!: number;
  @ApiProperty({ type: Number })
  totalPages!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class Webhook3ResponseDto {
  @ApiProperty({ type: Boolean })
  handled!: boolean;
}

/** One row of a scheduled revenue report — same shape order-service's export rows use. */
export class ExportRowResponseDto {
  @ApiProperty({ example: 'CASH' })
  label!: string;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
}

export class InternalExportRowsResponseDto {
  @ApiProperty({ type: [ExportRowResponseDto] })
  rows!: ExportRowResponseDto[];
}

/** Mirrors the repeated-refund scan answer exactly (15b). */
export class RefundCountRowResponseDto {
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: Number })
  refunds!: number;
  @ApiProperty({ type: Number })
  amountIdr!: number;
}

export class RefundCountsResponseDto {
  @ApiProperty({ type: [RefundCountRowResponseDto] })
  customers!: RefundCountRowResponseDto[];
}

/** What one receipt-photo retention sweep removed. `purged` is the key the purge executor reads. */
export class PurgeProofsResponseDto {
  @ApiProperty({ type: Number, description: 'Receipt photos deleted on this call.' })
  purged!: number;
}

/** K2.2: what one stale-payment sweep did, in the shape J7 gave every sweep. */
export class FlagUnconfirmedPaymentsResponseDto {
  @ApiProperty({ type: Number, description: 'Depots told about an unconfirmed paid order on this tick.' })
  flagged!: number;
  @ApiProperty({ type: Number, description: 'Notices that could not be sent.' })
  failed!: number;
  @ApiProperty({ type: Boolean, description: 'false when the round failed at something and flagged nothing.' })
  ok!: boolean;
}

export class RemindPendingPaymentsResponseDto {
  @ApiProperty({ type: Number, description: 'Buyers reminded on this tick.' })
  reminded!: number;
  @ApiProperty({ type: Number, description: 'Reminders that could not be sent.' })
  failed!: number;
  @ApiProperty({
    type: Boolean,
    description: 'false when the round failed at something and reminded nobody; sweep.sh withholds the heartbeat.',
  })
  ok!: boolean;
}

export class ExpirePendingPaymentsResponseDto {
  @ApiProperty({ type: Number, description: 'Stale PENDING payments failed on this tick.' })
  expired!: number;
  @ApiProperty({ type: Number, description: 'Rows the sweep could not move.' })
  failed!: number;
  @ApiProperty({
    type: Boolean,
    description:
      'J7: false when the round failed at something and expired nothing. sweep.sh withholds the scheduler heartbeat on false.',
  })
  ok!: boolean;
}

/** CA-2-59: money refunded at one depot in the window asked for. */
export class DepotRefundsByOrderResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  depotId!: string;
  @ApiProperty({ type: String, format: 'uuid' })
  orderId!: string;
  @ApiProperty({ type: Number })
  refundedIdr!: number;
}

export class DepotRefundsResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  depotId!: string;
  @ApiProperty({ type: Number })
  refundedIdr!: number;
}
