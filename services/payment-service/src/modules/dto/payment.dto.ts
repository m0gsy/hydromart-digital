import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsEnum,
  IsISO8601,
  IsIn,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

import { PaymentMethod, PaymentStatus } from '../../domain/payment';

import { IsNotBefore, IsWithinDays, decimalMax } from '@hydromart/platform';

export class InitiatePaymentDto {
  @ApiProperty({ format: 'uuid', description: 'The order being paid for.' })
  @IsUUID()
  orderId!: string;

  @ApiProperty({ enum: PaymentMethod })
  @IsEnum(PaymentMethod)
  method!: PaymentMethod;

  @ApiProperty({ example: 45000, description: 'Amount to charge, in IDR.' })
  @Type(() => Number)
  @IsPositive()
  amount!: number;
}

/**
 * Counter sale: staff take the cash on the buyer's behalf, so the payer cannot be inferred
 * from the token the way it is for a customer-initiated payment.
 */
export class StaffInitiatePaymentDto extends InitiatePaymentDto {
  @ApiProperty({ format: 'uuid', description: 'Customer the payment belongs to.' })
  @IsUUID()
  customerId!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "Depot whose drawer takes the money — what the cashier's shift is measured against.",
  })
  @IsOptional()
  @IsUUID()
  depotId?: string;
}

/** WhatsApp ordering: order-service asks for a WhatsApp order's active payment. */
export class PaymentForWaOrderDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  orderId!: string;

  @ApiProperty({ enum: ['CASH', 'QRIS'], description: 'How the WhatsApp order is paid (orders.waPaymentMethod).' })
  @IsIn(['CASH', 'QRIS'])
  method!: 'CASH' | 'QRIS';
}

/** HD-4: what a receipt from a tracking link came to. */
export class TrackedProofResponseDto {
  @ApiProperty({
    enum: ['SENT', 'KEPT_CANCELLED'],
    description:
      'SENT: the receipt waits for the depot to confirm. KEPT_CANCELLED: the order was cancelled; the receipt is kept for the refund.',
  })
  outcome!: 'SENT' | 'KEPT_CANCELLED';
}

/** The person a PDP export is about, as auth-service sends every owner of their data. */
export class PdpSubjectDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  customerId!: string;

  /** Sent to every owner; payments are keyed on `customerId`. Undeclared, the pipe answers 400. */
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string | null;
}

/** A PDP export's payment section: every payment of one person, and whether the list stopped at its cap. */
export class PdpPaymentExportResponseDto {
  @ApiProperty({ description: 'True when the list stopped at its cap; the export then says so.' })
  truncated!: boolean;

  @ApiProperty({ type: [Object], description: 'Each payment, with its receipt as an expiring link.' })
  items!: unknown[];
}

/** Counter void: reverse whatever payment the order has, named by the order. */
export class VoidForOrderDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  orderId!: string;

  @ApiProperty({ example: 'Pembeli salah pilih ukuran galon.' })
  @IsString()
  @MaxLength(255)
  reason!: string;

  /**
   * Which service reversed it. Optional, defaulting to the historical `order-service` so
   * the counter-void caller keeps working unchanged.
   *
   * CA-4-03: this route stopped having exactly one caller. delivery-service now uses it
   * when a courier hands cash back at the door, and the payment history was recording
   * `order-service` for both — naming the wrong actor on a money reversal, which is the
   * same class of defect as CA-2-67 ("perubahan setelan uang tidak pernah masuk log").
   */
  @ApiPropertyOptional({ example: 'delivery-service' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  changedBy?: string;
}

/** Shift close: how much cash one depot took over the shift window. */
export class DepotCashQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  depotId!: string;

  @ApiPropertyOptional({ format: 'date-time', description: 'Start of the window (inclusive).' })
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional({ format: 'date-time', description: 'End of the window (inclusive).' })
  @IsOptional()
  @IsDateString()
  @IsNotBefore('from')
  @IsWithinDays('from')
  to?: string;

  /**
   * C2: the shift asking. Present = "this drawer's cash" (its own payments plus any that
   * predate the column and fall in the window). Absent = the whole depot over the window,
   * which is what the daily report wants.
   */
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'The cashier shift asking, if it is a shift close.',
  })
  @IsOptional()
  @IsUUID()
  cashierShiftId?: string;
}

/**
 * Daily report: the PAID cash on a depot's day, order by order.
 *
 * A POST with a body rather than a query string — a busy depot's day is hundreds of order
 * ids, which is past what a URL can carry. Bounded at 1.000 so one caller cannot ask the
 * payment book for the whole network in a single read.
 */
export class CashByOrderDto {
  @ApiProperty({ type: [String], format: 'uuid', maxItems: 1000 })
  @IsArray()
  @ArrayMaxSize(1000)
  @IsUUID('4', { each: true })
  orderIds!: string[];
}

/**
 * Depot reconciliation: the payments behind one page of a depot's orders.
 *
 * Bounded at 100 — one screen's worth. The daily report above asks for a whole day and is
 * bounded at 1.000; this is a console table, and letting it ask for the same volume would
 * turn a page render into a report run.
 */
export class PaymentsForOrdersDto {
  @ApiProperty({ type: [String], format: 'uuid', maxItems: 100 })
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('4', { each: true })
  orderIds!: string[];
}

export class ListPaymentsQueryDto {
  @ApiPropertyOptional({
    description:
      'Keyset cursor from the previous response (`nextCursor`). Reads the next page ' +
      'without an OFFSET; `page` is ignored when this is given.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cursor?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  orderId?: string;

  @ApiPropertyOptional({ enum: PaymentStatus })
  @IsOptional()
  @IsEnum(PaymentStatus)
  status?: PaymentStatus;

  @ApiPropertyOptional({ default: 1, minimum: 1, maximum: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  page?: number;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class UnsettledByMethodQueryDto {
  @ApiPropertyOptional({ format: 'date-time', description: 'Start of the window (inclusive).' })
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional({ format: 'date-time', description: 'End of the window (inclusive).' })
  @IsOptional()
  @IsDateString()
  @IsNotBefore('from')
  @IsWithinDays('from')
  to?: string;
}

export class CashCollectedQueryDto {
  @ApiProperty({
    description: 'Comma-separated order UUIDs to sum PAID cash over (max 500).',
    example: '1a2b…,3c4d…',
  })
  @Transform(({ value }) =>
    typeof value === 'string'
      ? value
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean)
      : value,
  )
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  orderIds!: string[];
}

export class ConfirmPaymentDto {
  @ApiPropertyOptional({
    example: 50000,
    description: 'COD cash handed over (IDR). Change owed back is computed and returned.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsPositive()
  cashReceived?: number;

  /**
   * K2.9: when the courier actually took the cash, for a COD confirmed from the offline
   * queue. Clamped by the service — never later than now, never older than the queue's own
   * retention — because shift close reads `paidAt` to decide whose drawer the notes belong
   * to. Absent means "now", which is what every online confirmation sends.
   */
  @ApiPropertyOptional({
    example: '2026-08-24T09:00:00.000Z',
    description: 'Device capture time for an offline-queued COD confirmation (ISO 8601).',
  })
  @IsOptional()
  @IsISO8601()
  capturedAt?: string;
}

export class RefundPaymentDto {
  @ApiPropertyOptional({ example: 'Order cancelled by customer.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;

  @ApiPropertyOptional({
    example: 20000,
    description:
      'DEP-26: whole rupiah to return, 1..payment amount. Omitted = the whole payment. One refund per payment: a part-refund still ends REFUNDED.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(decimalMax(12, 2))
  amountIdr?: number;
}

/**
 * CA-2-34: rejecting a refund REQUIRES a reason.
 *
 * The reject route took `RefundPaymentDto`, whose reason is optional, and the service then
 * fell back to `payment.refundReason` — the REQUESTER's words — so the audit trail read as
 * though the person refusing had written the reason the person asking had written. A
 * refusal that spends nobody's money still ends somebody's claim, and it has to say why.
 */
export class RejectRefundDto {
  @ApiProperty({ example: 'Barang sudah diterima dan tidak ada keluhan.' })
  @IsString()
  @MinLength(4)
  @MaxLength(255)
  reason!: string;
}

export class PaymentWebhookDto {
  @ApiProperty({ description: 'Provider charge reference.' })
  @IsString()
  @MaxLength(200)
  reference!: string;

  @ApiProperty({ enum: ['PAID', 'FAILED'] })
  @IsIn(['PAID', 'FAILED'])
  event!: 'PAID' | 'FAILED';

  @ApiProperty({
    example: 1785800000000,
    description:
      'Epoch milliseconds the provider signed at. Must be within 5 minutes of server time — ' +
      'it is inside the HMAC, so it cannot be edited to refresh a captured request.',
  })
  @Type(() => Number)
  @IsInt()
  timestamp!: number;

  @ApiProperty({
    description:
      'HMAC-SHA256, with the webhook secret, over every field of this payload except ' +
      '`signature`: sorted by key and joined as `k=v&k=v`.',
  })
  @IsString()
  @MaxLength(200)
  signature!: string;
}

/** Window + threshold for the repeated-refund fraud scan (15b, internal auth). */
export class RefundCountsQueryDto {
  @ApiProperty({ format: 'date-time' })
  @IsDateString()
  from!: string;

  @ApiProperty({ format: 'date-time' })
  @IsDateString()
  to!: string;

  @ApiProperty({ minimum: 2, maximum: 100, description: 'Least refunds to be reported.' })
  @Type(() => Number)
  @IsInt()
  @Min(2)
  @Max(100)
  minRefunds!: number;
}

/**
 * The refund rule the HQ queue states in its own subtitle.
 *
 * `REFUND_HQ_THRESHOLD` is an env var: an operator can raise it and no screen notices.
 * The subtitle of the queue is precisely the sentence that must not drift from the rule
 * that decides what lands in the queue, so it reads the number instead of asserting it.
 */
export class RefundRulesDto {
  @ApiProperty({ description: 'Refunds above this amount need HQ approval first.' })
  hqApprovalThresholdIdr!: number;
}

/**
 * CA-2-59: the depots and window the network P&L is asking about. Comma-separated ids,
 * the same shape hr-service and payout-service use for their "many depots, one call"
 * internal routes.
 */
export class DepotRefundsQueryDto {
  @ApiProperty({ example: 'uuid-a,uuid-b', description: 'Comma-separated depot ids.' })
  @IsString()
  depotIds!: string;

  @ApiProperty({ format: 'date-time' })
  @IsDateString()
  from!: string;

  @ApiProperty({ format: 'date-time', description: 'Exclusive end of the window.' })
  @IsDateString()
  to!: string;
}

/** HD-6 H2: money by depot of the order, for the AI read API. */
export class DepotMoneyQueryDto {
  @ApiProperty({ enum: ['collected', 'pending', 'refunded'] })
  @IsIn(['collected', 'pending', 'refunded'])
  kind!: 'collected' | 'pending' | 'refunded';

  @ApiProperty({ example: 'uuid-a,uuid-b', description: 'Comma-separated depot ids, at most 100.' })
  @Matches(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(,[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){0,99}$/i,
  )
  depotIds!: string;

  @ApiProperty({ format: 'date-time' })
  @IsDateString()
  from!: string;

  @ApiProperty({ format: 'date-time', description: 'Exclusive end of the window, after `from`, at most 400 days later.' })
  @IsDateString()
  @IsNotBefore('from')
  @IsWithinDays('from', 400)
  to!: string;
}

/** The closing report: one depot's collected money, row by row. A depot-day; a month at most. */
export class DepotMoneyRowsQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  depotId!: string;

  @ApiProperty({ format: 'date-time' })
  @IsDateString()
  from!: string;

  @ApiProperty({ format: 'date-time', description: 'Exclusive end of the window, after `from`, at most 31 days later.' })
  @IsDateString()
  @IsNotBefore('from')
  @IsWithinDays('from', 31)
  to!: string;
}

/**
 * Retention sweep body. admin-service computes the cutoff from the `payment_proof` policy;
 * payment-service owns the rows and never the rule — the same shape as delivery-service's
 * `PurgeProofsDto`, because it is the same purge engine on the other end.
 */
export class PurgeProofsDto {
  @ApiProperty({ type: String, format: 'date-time' })
  @IsISO8601()
  cutoff!: string;
}

/** PAY-1: the proof as a link that expires; null when the payment carries none. */
export class ProofLinkResponseDto {
  @ApiProperty({ type: String, nullable: true })
  proofUrl!: string | null;
}
