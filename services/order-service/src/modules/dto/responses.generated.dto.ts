// GENERATED (audit D-6) — mirrors of the shapes these routes already return.
// Regenerate rather than hand-edit: the point is that the documented schema cannot
// drift from the response. No field is added, removed or renamed here.
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** Mirrors `SalesBucket` exactly — generated for audit D-6, no field added or removed. */
export class SalesBucketResponseDto {
  @ApiProperty({ type: String })
  period!: string;
  @ApiProperty({ type: Number })
  orderCount!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
}

/** Mirrors `SalesReport` exactly — generated for audit D-6, no field added or removed. */
export class SalesReportResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ enum: ['daily', 'monthly'] })
  granularity!: string;
  @ApiProperty({ type: [SalesBucketResponseDto] })
  buckets!: SalesBucketResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class DepotRatingsReportRecentResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  orderId!: string;
  @ApiProperty({ type: String, format: 'uuid' })
  customerId!: string;
  @ApiProperty({ type: String })
  customerName!: string;
  @ApiProperty({ type: Number })
  stars!: number;
  @ApiProperty({ type: String, nullable: true })
  comment!: string | null;
  @ApiProperty({ type: String })
  createdAt!: string;
}

/** Mirrors `DepotRatingsReport` exactly — generated for audit D-6, no field added or removed. */
export class DepotRatingsReportResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: Number, nullable: true })
  average!: number | null;
  @ApiProperty({ type: Number })
  count!: number;
  @ApiProperty({ type: Object })
  distribution!: unknown;
  @ApiProperty({ type: [DepotRatingsReportRecentResponseDto] })
  recent!: DepotRatingsReportRecentResponseDto[];
}

/** Mirrors `RevenueByProductReport` exactly — generated for audit D-6, no field added or removed. */
export class RevenueByProductReportResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ enum: ['product'] })
  grouping!: string;
  @ApiProperty({ type: [Object] })
  items!: unknown[];
}

/** Mirrors `RetentionCohortRow` exactly — generated for audit D-6, no field added or removed. */
export class RetentionCohortRowResponseDto {
  @ApiProperty({ type: String })
  label!: string;
  @ApiProperty({ type: Number })
  cohortSize!: number;
  @ApiProperty({ type: [Number] })
  cells!: number[];
}

/** Mirrors `RetentionCohortReport` exactly — generated for audit D-6, no field added or removed. */
export class RetentionCohortReportResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ type: [RetentionCohortRowResponseDto] })
  rows!: RetentionCohortRowResponseDto[];
}

/** Mirrors `HourBucket` exactly. */
export class HourBucketResponseDto {
  @ApiProperty({ type: Number, minimum: 0, maximum: 23 })
  hour!: number;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenueIdr!: number;
}

/** Mirrors `CashierDaily` exactly. `cashierId` null is the "not recorded" line. */
export class CashierDailyResponseDto {
  @ApiProperty({ type: String, nullable: true })
  cashierId!: string | null;
  @ApiProperty({ type: String, nullable: true })
  label!: string | null;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenueIdr!: number;
  @ApiProperty({ type: Number, description: 'Buyers this cashier sold to for the first time today.' })
  newBuyers!: number;
}

/** Mirrors `DepotCourierDaily` exactly — generated for audit D-6, no field added or removed. */
export class DepotCourierDailyResponseDto {
  @ApiProperty({ type: String })
  name!: string;
  @ApiProperty({ type: Number })
  completed!: number;
  @ApiProperty({ type: Number })
  failed!: number;
  @ApiProperty({ type: Number })
  codIdr!: number;
}

/** Mirrors `DepotDailyReport` exactly — generated for audit D-6, no field added or removed. */
export class DepotDailyReportResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: String })
  date!: string;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenueIdr!: number;
  @ApiProperty({ type: Number })
  gallonsDelivered!: number;
  @ApiProperty({ type: Number, nullable: true })
  gallonsReturned!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  gallonsDamaged!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  codCollectedIdr!: number | null;
  @ApiProperty({ type: Number })
  failedDeliveries!: number;
  @ApiProperty({ type: [DepotCourierDailyResponseDto] })
  perCourier!: DepotCourierDailyResponseDto[];
  @ApiProperty({
    type: [HourBucketResponseDto],
    description: 'All 24 hours of the business day; empty hours are zeros.',
  })
  byHour!: HourBucketResponseDto[];
  @ApiProperty({
    type: [CashierDailyResponseDto],
    description: 'Counter sales by cashier, biggest first.',
  })
  perCashier!: CashierDailyResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class DepotWeeklyReportRevenueByDayResponseDto {
  @ApiProperty({ type: String })
  day!: string;
  @ApiProperty({ type: Number })
  revenueIdr!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class DepotWeeklyReportTopProductsResponseDto {
  @ApiProperty({ type: String })
  label!: string;
  @ApiProperty({ type: Number })
  qty!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class DepotWeeklyReportTopCourierResponseDto {
  @ApiProperty({ type: String })
  name!: string;
  @ApiProperty({ type: Number })
  delivered!: number;
  @ApiProperty({ required: false, type: Number })
  rating?: number;
}

/** Mirrors `DepotWeeklyReport` exactly — generated for audit D-6, no field added or removed. */
export class DepotWeeklyReportResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: String })
  from!: string;
  @ApiProperty({ type: String })
  to!: string;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenueIdr!: number;
  @ApiProperty({ type: Number })
  avgPerDayIdr!: number;
  @ApiProperty({ type: [DepotWeeklyReportRevenueByDayResponseDto] })
  revenueByDay!: DepotWeeklyReportRevenueByDayResponseDto[];
  @ApiProperty({
    type: [HourBucketResponseDto],
    description: 'The window by hour of day; empty hours are zeros.',
  })
  byHour!: HourBucketResponseDto[];
  @ApiProperty({ type: [DepotWeeklyReportTopProductsResponseDto] })
  topProducts!: DepotWeeklyReportTopProductsResponseDto[];
  @ApiProperty({ required: false, type: DepotWeeklyReportTopCourierResponseDto })
  topCourier?: DepotWeeklyReportTopCourierResponseDto;
}

/** Mirrors `DepotCompareRow` exactly — generated for audit D-6, no field added or removed. */
export class DepotCompareRowResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenueIdr!: number;
}

/** Mirrors `DepotCompareReport` exactly — generated for audit D-6, no field added or removed. */
export class DepotCompareReportResponseDto {
  @ApiProperty({ type: Boolean, description: 'False when the caller may not read pay figures (payrollRead).' })
  payVisible!: boolean;
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ type: [DepotCompareRowResponseDto] })
  depots!: DepotCompareRowResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class DepotMonthlyReportTopCourierResponseDto {
  @ApiProperty({ type: String })
  name!: string;
  @ApiProperty({ type: Number })
  delivered!: number;
}

export class DepotMonthlyReportGovernanceResponseDto {
  @ApiProperty({ type: Number })
  approvalsReviewed!: number;
  @ApiProperty({ type: Number })
  opnameVarianceIdr!: number;
  @ApiProperty({ type: Number })
  settlementVarianceIdr!: number;
  @ApiProperty({ type: Number })
  daysClosed!: number;
}

/** Mirrors `DepotMonthlyReport` exactly — generated for audit D-6, no field added or removed. */
export class DepotMonthlyReportResponseDto {
  @ApiProperty({ type: Boolean, description: 'False when the caller may not read pay figures (payrollRead).' })
  payVisible!: boolean;
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: String })
  month!: string;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenueIdr!: number;
  @ApiProperty({ type: Number, description: 'ORD-08: refunded on the same orders.' })
  refundedIdr!: number;
  @ApiProperty({ type: Number, description: 'ORD-08: revenueIdr minus refundedIdr.' })
  netRevenueIdr!: number;
  @ApiProperty({ type: Number })
  activeCustomers!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Arus kas bersih: (revenue − refunded) − purchases − net payroll − cash out.',
  })
  netCashFlowIdr!: number | null;
  @ApiProperty({ type: Number, nullable: true, deprecated: true })
  netProfitIdr!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  slaPct!: number | null;
  @ApiProperty({ type: Number })
  gallons!: number;
  @ApiProperty({ type: Number })
  prevGallons!: number;
  @ApiProperty({ type: Number })
  gallonsDelta!: number;
  @ApiProperty({ type: Number, nullable: true })
  growthPct!: number | null;
  @ApiProperty({ type: Number })
  avgGallonsPerDay!: number;
  @ApiProperty({ type: DepotMonthlyReportGovernanceResponseDto, nullable: true })
  governance!: DepotMonthlyReportGovernanceResponseDto | null;
  @ApiProperty({ required: false, type: DepotMonthlyReportTopCourierResponseDto })
  topCourier?: DepotMonthlyReportTopCourierResponseDto;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class AudienceReachResponseDto {
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
  @ApiProperty({ type: Number })
  count!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class SegmentEstimateResponseDto {
  @ApiProperty({ type: Number })
  count!: number;
  @ApiProperty({ type: Number, nullable: true })
  recencyDays!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  minOrders!: number | null;
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
}

/** Mirrors `ResellerRollupRow` exactly — generated for audit D-6, no field added or removed. */
export class ResellerRollupRowResponseDto {
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: Number, description: 'Delivered gallons at ANY depot (J12).' })
  volumeQty!: number;
  @ApiProperty({ type: Number, description: "The home depot's own share of volumeQty." })
  volumeAtDepotQty!: number;
  @ApiProperty({ type: Number })
  prevVolumeQty!: number;
  @ApiProperty({ type: Number })
  orderCount!: number;
  @ApiProperty({ type: String, nullable: true })
  lastOrderAt!: string | null;
}

/** Mirrors `ResellerRollupReport` exactly — generated for audit D-6, no field added or removed. */
export class ResellerRollupReportResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: String })
  month!: string;
  @ApiProperty({ type: [ResellerRollupRowResponseDto] })
  rows!: ResellerRollupRowResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class CustomerRecentOrdersResponseDto {
  @ApiProperty({ type: String })
  id!: string;
  @ApiProperty({ type: String })
  orderNumber!: string;
  @ApiProperty({ type: String })
  status!: string;
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: String })
  createdAt!: string;
}

/** Mirrors `CustomerSummary` exactly — generated for audit D-6, no field added or removed. */
export class CustomerResponseDto {
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: Number })
  orderCount!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
  @ApiProperty({ type: String, nullable: true })
  firstOrderAt!: string | null;
  @ApiProperty({ type: String, nullable: true })
  lastOrderAt!: string | null;
  @ApiProperty({ type: [CustomerRecentOrdersResponseDto] })
  recentOrders!: CustomerRecentOrdersResponseDto[];
}

/** Mirrors `SettingDef` exactly — generated for audit D-6, no field added or removed. */
export class SettingDefResponseDto {
  @ApiProperty({ type: String })
  key!: string;
  @ApiProperty({ type: String })
  label!: string;
  @ApiProperty({ type: Object })
  type!: unknown;
  @ApiProperty({ required: false, type: String })
  unit?: string;
  @ApiProperty({ required: false, type: Number })
  min?: number;
  @ApiProperty({ required: false, type: Number })
  max?: number;
  @ApiProperty({ type: Object })
  envDefault!: unknown;
  @ApiProperty({ required: false, type: Boolean })
  global?: boolean;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class SchemaResponseDto {
  @ApiProperty({ type: [SettingDefResponseDto] })
  defs!: SettingDefResponseDto[];
  @ApiProperty({ type: Object })
  effective!: unknown;
}

/** Mirrors `SubscriptionPlanCount` exactly — generated for audit D-6, no field added or removed. */
export class SubscriptionPlanCountResponseDto {
  @ApiProperty({ type: String })
  productName!: string;
  @ApiProperty({ type: Object })
  frequency!: unknown;
  @ApiProperty({ type: Number })
  subscribers!: number;
}

/** Mirrors `SubscriptionNetworkSummaryView` exactly — generated for audit D-6, no field added or removed. */
export class SubscriptionNetworkSummaryResponseDto {
  @ApiProperty({ type: Number })
  activeSubscriptions!: number;
  @ApiProperty({ type: Number })
  activeSubscribers!: number;
  @ApiProperty({ type: [SubscriptionPlanCountResponseDto] })
  plans!: SubscriptionPlanCountResponseDto[];
  @ApiProperty({ type: Number })
  estMonthlyDeliveries!: number;
}

/** Mirrors `RerouteMove` (P3-3). */
export class RerouteMoveResponseDto {
  @ApiProperty({ type: String, nullable: true })
  fromDepotId!: string | null;
  @ApiProperty({ type: String, nullable: true })
  toDepotId!: string | null;
  @ApiProperty({ type: Number })
  count!: number;
}

/** Mirrors `RerouteCounts` (P3-3). */
export class SubscriptionReroutePreviewResponseDto {
  @ApiProperty({ type: Number })
  affected!: number;
  @ApiProperty({ type: Number })
  unserved!: number;
  @ApiProperty({ type: [RerouteMoveResponseDto] })
  moves!: RerouteMoveResponseDto[];
}

/** Mirrors `CartLineView` exactly — generated for audit D-6, no field added or removed. */
export class CartLineResponseDto {
  @ApiProperty({ type: String })
  productId!: string;
  @ApiProperty({ type: String })
  productName!: string;
  @ApiProperty({ type: String })
  sku!: string;
  @ApiProperty({ type: String })
  unit!: string;
  @ApiProperty({ type: Number })
  unitPrice!: number;
  @ApiProperty({ type: Number })
  quantity!: number;
  @ApiProperty({ type: Number })
  lineTotal!: number;
  @ApiProperty({ type: Boolean })
  isGallon!: boolean;
  @ApiProperty({ type: String, nullable: true })
  imageUrl!: string | null;
}

/** Mirrors `CartResellerView` exactly — generated for audit D-6, no field added or removed. */
export class CartResellerResponseDto {
  @ApiProperty({ type: Boolean })
  applies!: boolean;
  @ApiProperty({ type: Number })
  discountPct!: number;
  @ApiProperty({ type: Number })
  flatGallonPriceIdr!: number;
  @ApiProperty({ type: Number, nullable: true })
  discount!: number | null;
}

/** Mirrors `CartRemovedLineView` exactly (CA-3-23). */
export class CartRemovedLineResponseDto {
  @ApiProperty({ type: String })
  productId!: string;
  @ApiProperty({ type: String, nullable: true })
  productName!: string | null;
  @ApiProperty({ type: Number })
  quantity!: number;
}

/** Mirrors `CartView` exactly — generated for audit D-6, no field added or removed. */
export class CartResponseDto {
  @ApiProperty({ type: [CartLineResponseDto] })
  items!: CartLineResponseDto[];
  @ApiProperty({ type: [CartRemovedLineResponseDto] })
  removed!: CartRemovedLineResponseDto[];
  @ApiProperty({ type: Number })
  subtotal!: number;
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
  @ApiProperty({ enum: ['DEPOT', 'CATALOG'] })
  pricingBasis!: 'DEPOT' | 'CATALOG';
  @ApiProperty({ type: CartResellerResponseDto, nullable: true })
  reseller!: CartResellerResponseDto | null;
}

/** Mirrors `MeterReading` exactly — generated for audit D-6, no field added or removed. */
export class MeterReadingResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: String })
  date!: string;
  @ApiProperty({ type: Number })
  openingM3!: number;
  @ApiProperty({ type: Number, nullable: true })
  closingM3!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  sourceOpeningM3!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  sourceClosingM3!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  openingTankPct!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  closingTankPct!: number | null;
  @ApiProperty({ type: String })
  openedBy!: string;
  @ApiProperty({ type: String, format: 'date-time' })
  openedAt!: string;
  @ApiProperty({ type: String, nullable: true })
  closedBy!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  closedAt!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  alertedAt!: string | null;
  @ApiProperty({ type: String, nullable: true })
  note!: string | null;
  // Owner decision 2026-11-20: the latest correction of a previous day.
  @ApiProperty({ type: String, nullable: true, format: 'date-time' })
  correctedAt!: string | null;
  @ApiProperty({ type: String, nullable: true })
  correctedBy!: string | null;
  @ApiProperty({ type: String, nullable: true })
  correctionReason!: string | null;
}

/** Mirrors `TankStatus` exactly — #24. */
export class TankStatusResponseDto {
  @ApiProperty({ type: Number, nullable: true })
  levelPct!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  liters!: number | null;
  @ApiProperty({ type: Number })
  capacityLiters!: number;
  @ApiProperty({ type: Number, nullable: true })
  avgDailyLiters!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  hoursRemaining!: number | null;
}

/** Mirrors `MeterReconciliation` exactly — generated for audit D-6, no field added or removed. */
export class MeterReconciliationResponseDto {
  @ApiProperty({ type: Number })
  soldLiters!: number;
  @ApiProperty({ type: Number })
  unmeasuredLines!: number;
  @ApiProperty({ type: Number })
  gallonsDelivered!: number;
  @ApiProperty({ type: Number })
  revenueIdr!: number;
  @ApiProperty({ type: Number })
  gallonSalesIdr!: number;
  @ApiProperty({ type: Number })
  gallonsSold!: number;
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: String })
  date!: string;
  @ApiProperty({ type: MeterReadingResponseDto, nullable: true })
  reading!: MeterReadingResponseDto | null;
  @ApiProperty({ type: Number, nullable: true })
  meterLiters!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  varianceLiters!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  varianceGallons!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  varianceIdr!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  roYieldPct!: number | null;
  @ApiProperty({ type: Number })
  referenceVolumeMl!: number;
  @ApiProperty({ type: Number })
  toleranceLiters!: number;
  @ApiProperty({ type: Boolean })
  overTolerance!: boolean;
  @ApiProperty({ type: TankStatusResponseDto })
  tank!: TankStatusResponseDto;
  @ApiProperty({ type: String, nullable: true, description: 'Who corrected this previous day (owner decision 2026-11-20).' })
  correctedByName!: string | null;
}

/** Mirrors `MeterHistoryRow` exactly — generated for audit D-6, no field added or removed. */
export class MeterHistoryRowResponseDto {
  @ApiProperty({ type: String })
  day!: string;
  @ApiProperty({ type: Number, nullable: true })
  meterLiters!: number | null;
  @ApiProperty({ type: Number })
  soldLiters!: number;
  @ApiProperty({ type: Number, nullable: true })
  varianceLiters!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  varianceGallons!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  varianceIdr!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  sourceLiters!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  roYieldPct!: number | null;
}

/** Mirrors `OrderItemRecord` exactly — generated for audit D-6, no field added or removed. */
export class OrderItemResponseDto {
  @ApiProperty({ type: String })
  id!: string;
  @ApiProperty({ type: String })
  productId!: string;
  @ApiProperty({ type: String })
  productName!: string;
  @ApiProperty({ type: String })
  sku!: string;
  @ApiProperty({ type: String })
  unit!: string;
  @ApiProperty({ type: Number, nullable: true })
  volumeMl!: number | null;
  @ApiProperty({ type: Boolean })
  isGallon!: boolean;
  @ApiProperty({ type: Number })
  unitPrice!: number;
  @ApiProperty({ type: Number })
  quantity!: number;
  @ApiProperty({ type: Number })
  lineTotal!: number;
}

/** Mirrors `OrderStatusHistoryRecord` exactly — generated for audit D-6, no field added or removed. */
export class OrderStatusHistoryResponseDto {
  @ApiProperty({
    enum: [
      'CREATED',
      'CONFIRMED',
      'PREPARING',
      'DRIVER_ASSIGNED',
      'PICKED_UP',
      'ON_DELIVERY',
      'DELIVERED',
      'COMPLETED',
      'CANCELLED',
      'VOIDED',
    ],
  })
  status!: string;
  @ApiProperty({ type: String, nullable: true })
  changedBy!: string | null;
  @ApiProperty({ type: String, nullable: true })
  note!: string | null;
  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
}

/** #34: mirrors `PublicTrackingRecord` exactly — the whole point is that it carries nothing else. */
export class PublicTrackingStatusResponseDto {
  @ApiProperty({
    enum: [
      'CREATED',
      'CONFIRMED',
      'PREPARING',
      'DRIVER_ASSIGNED',
      'PICKED_UP',
      'ON_DELIVERY',
      'DELIVERED',
      'COMPLETED',
      'CANCELLED',
      'VOIDED',
    ],
  })
  status!: string;
  @ApiProperty({ type: String, format: 'date-time' })
  changedAt!: string;
}

export class PublicTrackingWaQrisResponseDto {
  @ApiProperty({ type: Number })
  amount!: number;
  @ApiProperty({ type: String })
  qrisImageUrl!: string;
  @ApiProperty({ type: Boolean })
  proofSent!: boolean;
}
export class PublicTrackingResponseDto {
  @ApiProperty({ type: String })
  orderNumber!: string;
  @ApiProperty({
    enum: [
      'CREATED',
      'CONFIRMED',
      'PREPARING',
      'DRIVER_ASSIGNED',
      'PICKED_UP',
      'ON_DELIVERY',
      'DELIVERED',
      'COMPLETED',
      'CANCELLED',
      'VOIDED',
    ],
  })
  status!: string;
  @ApiProperty({ type: String })
  city!: string;
  @ApiProperty({ type: String, nullable: true })
  driverFirstName!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  estimatedArrivalAt!: string | null;
  @ApiProperty({ type: PublicTrackingStatusResponseDto, isArray: true })
  statusHistory!: PublicTrackingStatusResponseDto[];
  @ApiPropertyOptional({
    type: PublicTrackingWaQrisResponseDto,
    description: 'HD-4: a WhatsApp order to pay by QRIS, still CREATED and unpaid.',
  })
  waQris?: PublicTrackingWaQrisResponseDto;
}

/** Mirrors `OrderRecord` exactly — generated for audit D-6, no field added or removed. */
export class OrderResponseDto {
  @ApiPropertyOptional({
    type: Boolean,
    description: 'Staff queue only: may staff close this DELIVERED order by hand (B1).',
  })
  staffCanComplete?: boolean;
  @ApiProperty({ type: String })
  recipientName!: string;
  @ApiProperty({ type: String })
  phone!: string;
  @ApiProperty({ type: String })
  addressLine!: string;
  @ApiProperty({ type: String })
  city!: string;
  @ApiProperty({ type: String })
  province!: string;
  @ApiProperty({ type: String, nullable: true })
  postalCode!: string | null;
  @ApiProperty({ type: Number, nullable: true })
  latitude!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  longitude!: number | null;
  @ApiProperty({ type: String, nullable: true })
  notes!: string | null;
  @ApiProperty({ type: String })
  id!: string;
  @ApiProperty({ type: String })
  orderNumber!: string;
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
  @ApiProperty({
    enum: [
      'CREATED',
      'CONFIRMED',
      'PREPARING',
      'DRIVER_ASSIGNED',
      'PICKED_UP',
      'ON_DELIVERY',
      'DELIVERED',
      'COMPLETED',
      'CANCELLED',
      'VOIDED',
    ],
  })
  status!: string;
  @ApiProperty({ type: Number })
  subtotal!: number;
  @ApiProperty({ type: Number })
  deliveryFee!: number;
  @ApiProperty({ type: Number })
  discount!: number;
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: String, nullable: true })
  driverName!: string | null;
  @ApiProperty({ type: String, nullable: true })
  driverPhone!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  estimatedArrivalAt!: string | null;
  @ApiProperty({ type: String, nullable: true })
  deliveryWindow!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  scheduledFor!: string | null;
  @ApiProperty({ type: Number })
  taxAmount!: number;
  @ApiProperty({ type: Number, nullable: true })
  taxPercent!: number | null;
  @ApiProperty({ type: Boolean })
  isWalkIn!: boolean;
  @ApiProperty({ type: Boolean })
  isPickup!: boolean;
  @ApiProperty({
    type: String,
    enum: ['CASH', 'QRIS'],
    nullable: true,
    description: 'WhatsApp ordering: how a WhatsApp order is paid; null for any other order.',
  })
  waPaymentMethod!: 'CASH' | 'QRIS' | null;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'C6: when the counter sale was reversed.',
  })
  voidedAt!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'C6: why it was reversed — the void report reads this.',
  })
  voidReason!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'D6: the subscription that produced this delivery, null for an order placed by hand. Before this the only link was the sweep’s idempotency key, which no read model exposed.',
  })
  subscriptionId!: string | null;
  @ApiProperty({ type: [OrderItemResponseDto] })
  items!: OrderItemResponseDto[];
  @ApiProperty({ type: [OrderStatusHistoryResponseDto] })
  history!: OrderStatusHistoryResponseDto[];
  @ApiProperty({ type: Boolean })
  reviewed!: boolean;
  @ApiProperty({ type: String, format: 'date-time' })
  statusChangedAt!: string;
  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class ExpireAbandonedResponseDto {
  @ApiProperty({ type: Number })
  cancelled!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalCompletedOrdersItemsResponseDto {
  @ApiProperty({ type: String })
  productId!: string;
  @ApiProperty({ type: String })
  productName!: string;
  @ApiProperty({ type: String })
  sku!: string;
  @ApiProperty({ type: String })
  unit!: string;
  @ApiProperty({ type: Number })
  quantity!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalCompletedOrdersResponseDto {
  @ApiProperty({ type: String })
  id!: string;
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
  @ApiProperty({ type: String, format: 'date-time' })
  completedAt!: string;
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: [InternalCompletedOrdersItemsResponseDto] })
  items!: InternalCompletedOrdersItemsResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalCompletedResponseDto {
  @ApiProperty({ type: [InternalCompletedOrdersResponseDto] })
  orders!: InternalCompletedOrdersResponseDto[];
  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalDepotSalesResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: Number })
  totalIdr!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalDepotCustomersCustomersResponseDto {
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: String, nullable: true })
  name!: string | null;
  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;
  @ApiProperty({ type: Number })
  orderCount!: number;
  @ApiProperty({ type: Number })
  totalSpent!: number;
  @ApiProperty({ type: String, nullable: true })
  firstOrderAt!: string | null;
  @ApiProperty({ type: String, nullable: true })
  lastOrderAt!: string | null;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalDepotCustomersResponseDto {
  @ApiProperty({ type: [InternalDepotCustomersCustomersResponseDto] })
  customers!: InternalDepotCustomersCustomersResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class RemindStaleResponseDto {
  @ApiProperty({ type: Number })
  reminded!: number;
}

/** Mirrors `OrderReviewRecord` exactly — generated for audit D-6, no field added or removed. */
export class OrderReviewResponseDto {
  @ApiProperty({ type: String })
  id!: string;
  @ApiProperty({ type: String })
  orderId!: string;
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: Number })
  rating!: number;
  @ApiProperty({ type: [String] })
  aspects!: string[];
  @ApiProperty({ type: String, nullable: true })
  comment!: string | null;
  @ApiProperty({ type: Number })
  tipAmount!: number;
  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalConfirmResponseDto {
  @ApiProperty({ type: String })
  orderId!: string;
  @ApiProperty({
    enum: [
      'CREATED',
      'CONFIRMED',
      'PREPARING',
      'DRIVER_ASSIGNED',
      'PICKED_UP',
      'ON_DELIVERY',
      'DELIVERED',
      'COMPLETED',
      'CANCELLED',
      'VOIDED',
    ],
  })
  status!: string;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalRefundResponseDto {
  @ApiProperty({ type: String })
  orderId!: string;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalTotalResponseDto {
  @ApiProperty({ type: String })
  orderId!: string;
  @ApiProperty({ type: Number })
  total!: number;
}

/** Mirrors `RatingSummary` exactly — generated for audit D-6, no field added or removed. */
export class RatingResponseDto {
  @ApiProperty({ type: Number, nullable: true })
  average!: number | null;
  @ApiProperty({ type: Number })
  count!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class AudienceReach2ResponseDto {
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
  @ApiProperty({ type: Number })
  count!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class SegmentEstimate2ResponseDto {
  @ApiProperty({ type: Number })
  count!: number;
  @ApiProperty({ type: Number, nullable: true })
  recencyDays!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  minOrders!: number | null;
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class Schema2ResponseDto {
  @ApiProperty({ type: [SettingDefResponseDto] })
  defs!: SettingDefResponseDto[];
  @ApiProperty({ type: Object })
  effective!: unknown;
}

/** Mirrors `SubscriptionRecord` exactly — generated for audit D-6, no field added or removed. */
export class SubscriptionResponseDto {
  @ApiProperty({ type: String })
  recipientName!: string;
  @ApiProperty({ type: String })
  phone!: string;
  @ApiProperty({ type: String })
  addressLine!: string;
  @ApiProperty({ type: String })
  city!: string;
  @ApiProperty({ type: String })
  province!: string;
  @ApiProperty({ type: String, nullable: true })
  postalCode!: string | null;
  @ApiProperty({ type: Number, nullable: true })
  latitude!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  longitude!: number | null;
  @ApiProperty({ type: String, nullable: true })
  notes!: string | null;
  @ApiProperty({ type: String })
  id!: string;
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: String })
  productId!: string;
  @ApiProperty({ type: String })
  productName!: string;
  @ApiProperty({ type: String })
  unit!: string;
  @ApiProperty({ type: Number })
  quantity!: number;
  @ApiProperty({ type: Object })
  frequency!: unknown;
  @ApiProperty({ type: Object })
  status!: unknown;
  @ApiProperty({ type: String, format: 'date-time' })
  nextDeliveryAt!: string;
  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class DiscountResponseDto {
  @ApiProperty({ type: Number })
  rate!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class ProcessDueResponseDto {
  @ApiProperty({ type: Number })
  placed!: number;
}

/** Mirrors `Page<OrderRecord>` — the paged envelope this route already returns. */
export class PagedOrderResponseDto {
  @ApiProperty({ type: [OrderResponseDto] })
  items!: OrderResponseDto[];
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: Number })
  page!: number;
  @ApiProperty({ type: Number })
  limit!: number;
  @ApiProperty({ type: Number })
  totalPages!: number;
}

/** Mirrors `CustomerSales` exactly — generated for audit D-6, no field added or removed. */
export class CustomerSalesResponseDto {
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: Number })
  orderCount!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
}

/** Mirrors the response of this route (`ReportRangeView & { items: CustomerSales[] }`). */
export class TopCustomersResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ type: [CustomerSalesResponseDto] })
  items!: CustomerSalesResponseDto[];
}

/** Mirrors `DepotSales` exactly — generated for audit D-6, no field added or removed. */
export class DepotSalesResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: Number })
  orderCount!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
  @ApiProperty({ type: Number })
  commissionBase!: number;
}

/** Mirrors the response of this route (`ReportRangeView & { items: DepotSales[] }`). */
export class TopDepotsResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ type: [DepotSalesResponseDto] })
  items!: DepotSalesResponseDto[];
}

/** Mirrors `DepotShipping` exactly — generated for audit D-6, no field added or removed. */
export class DepotShippingResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: Number })
  shippingBilled!: number;
}

/** Mirrors the response of this route (`ReportRangeView & { items: DepotShipping[] }`). */
export class ShippingByDepotResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ type: [DepotShippingResponseDto] })
  items!: DepotShippingResponseDto[];
}

/** Mirrors `DepotRefund` exactly — generated for audit D-6, no field added or removed. */
export class DepotRefundResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: Number })
  refunded!: number;
}

/** Mirrors the response of this route (`ReportRangeView & { items: DepotRefund[] }`). */
export class RefundsByDepotResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ type: [DepotRefundResponseDto] })
  items!: DepotRefundResponseDto[];
}

/** Mirrors `DepotRating` exactly — generated for audit D-6, no field added or removed. */
export class DepotRatingResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: Number })
  rating!: number;
  @ApiProperty({ type: Number })
  reviewCount!: number;
}

/** Mirrors the response of this route (`ReportRangeView & { items: DepotRating[] }`). */
export class RatingByDepotResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ type: [DepotRatingResponseDto] })
  items!: DepotRatingResponseDto[];
}

/** Mirrors `StatusSummaryReport['window']` exactly. */
export class StatusSummaryWindowResponseDto {
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
  @ApiProperty({ type: Number, nullable: true })
  aov!: number | null;
  @ApiProperty({ type: Number })
  cancelled!: number;
  @ApiProperty({ type: Number })
  voided!: number;
  @ApiProperty({ type: Number })
  completed!: number;
  @ApiProperty({ type: Number })
  walkIn!: number;
  @ApiProperty({ type: Number })
  app!: number;
  @ApiProperty({ type: Number })
  refundedOrders!: number;
  @ApiProperty({ type: Number })
  refundedAmount!: number;
  @ApiProperty({ type: Number, nullable: true })
  cancelRate!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  refundRate!: number | null;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'number' } })
  byStatus!: Record<string, number>;
}

/** Mirrors `StatusSummaryReport['live']` exactly. */
export class StatusSummaryLiveResponseDto {
  @ApiProperty({ type: Number })
  inProgress!: number;
  @ApiProperty({ type: Number })
  unrouted!: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'number' } })
  byStatus!: Record<string, number>;
}

/** Mirrors `StatusSummaryReport` exactly. */
export class StatusSummaryResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ type: StatusSummaryWindowResponseDto })
  window!: StatusSummaryWindowResponseDto;
  @ApiProperty({ type: StatusSummaryLiveResponseDto })
  live!: StatusSummaryLiveResponseDto;
}

/** Mirrors `TimeAreaReport['byWeekday'][number]` exactly. */
export class TimeAreaWeekdayResponseDto {
  @ApiProperty({ type: Number, description: '0 = Monday .. 6 = Sunday.' })
  weekday!: number;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
}

/** Mirrors `TimeAreaReport['byArea'][number]` exactly. */
export class TimeAreaAreaResponseDto {
  @ApiProperty({ type: String })
  area!: string;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
}

/** Mirrors `NonNullable<TimeAreaReport['otherAreas']>` exactly. */
export class TimeAreaOtherResponseDto {
  @ApiProperty({ type: Number })
  areas!: number;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
}

/** Mirrors `TimeAreaReport` exactly. */
export class TimeAreaResponseDto {
  @ApiProperty({ type: String, nullable: true })
  from!: string | null;
  @ApiProperty({ type: String, nullable: true })
  to!: string | null;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
  @ApiProperty({
    type: 'array',
    items: { type: 'array', items: { type: 'number' } },
    description: 'Orders by [weekday 0 = Monday .. 6][hour 0..23], business time zone.',
  })
  heat!: number[][];
  @ApiProperty({ type: [TimeAreaWeekdayResponseDto] })
  byWeekday!: TimeAreaWeekdayResponseDto[];
  @ApiProperty({ type: [TimeAreaAreaResponseDto] })
  byArea!: TimeAreaAreaResponseDto[];
  @ApiProperty({ type: TimeAreaOtherResponseDto, nullable: true })
  otherAreas!: TimeAreaOtherResponseDto | null;
}

/** Mirrors `RecentActivityReport['items'][number]` exactly. */
export class RecentActivityItemResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;
  @ApiProperty({ type: String })
  orderNumber!: string;
  @ApiProperty({ type: String })
  status!: string;
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: Boolean })
  isWalkIn!: boolean;
  @ApiProperty({ type: Boolean })
  isPickup!: boolean;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  depotId!: string | null;
  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

/** Mirrors `RecentActivityReport` exactly. */
export class RecentActivityResponseDto {
  @ApiProperty({ type: [RecentActivityItemResponseDto] })
  items!: RecentActivityItemResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class ExpireAbandoned2ResponseDto {
  @ApiProperty({ type: Number })
  cancelled!: number;
  @ApiProperty({
    type: Number,
    description: 'Stale orders left live because their payment could not be settled (K2.3).',
  })
  failed!: number;
  @ApiProperty({
    type: Boolean,
    description:
      'J7: false when the round failed at something and cancelled nothing. sweep.sh withholds the scheduler heartbeat on false.',
  })
  ok!: boolean;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalCompleted2OrdersItemsResponseDto {
  @ApiProperty({ type: String })
  productId!: string;
  @ApiProperty({ type: String })
  productName!: string;
  @ApiProperty({ type: String })
  sku!: string;
  @ApiProperty({ type: String })
  unit!: string;
  @ApiProperty({ type: Number })
  quantity!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalCompleted2OrdersResponseDto {
  @ApiProperty({ type: String })
  id!: string;
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
  @ApiProperty({ type: String, format: 'date-time' })
  completedAt!: string;
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: [InternalCompleted2OrdersItemsResponseDto] })
  items!: InternalCompleted2OrdersItemsResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalCompleted2ResponseDto {
  @ApiProperty({ type: [InternalCompleted2OrdersResponseDto] })
  orders!: InternalCompleted2OrdersResponseDto[];
  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalDepotSales2ResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: Number })
  totalIdr!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalDailySalesBroadcastResponseDto {
  @ApiProperty({ type: Number })
  attempted!: number;
  @ApiProperty({ type: Number, description: 'Depots with no number on file to send to.' })
  skipped!: number;
  @ApiProperty({ type: Number, description: 'Depots whose update threw on the way out.' })
  failed!: number;
  @ApiProperty({
    type: Boolean,
    description:
      'J7: false when the round failed at something and reached nobody. sweep.sh withholds the scheduler heartbeat on false.',
  })
  ok!: boolean;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalDepotDailyGallonsDaysResponseDto {
  @ApiProperty({ type: String })
  day!: string;
  @ApiProperty({ type: Number })
  gallons!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalCountingOrdersResponseDto {
  @ApiProperty({ type: [String] })
  orderIds!: string[];
}

export class InternalDepotDailyGallonsResponseDto {
  @ApiProperty({ type: String })
  depotId!: string;
  @ApiProperty({ type: [InternalDepotDailyGallonsDaysResponseDto] })
  days!: InternalDepotDailyGallonsDaysResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalDepotCustomers2CustomersResponseDto {
  @ApiProperty({ type: String })
  customerId!: string;
  @ApiProperty({ type: String, nullable: true })
  name!: string | null;
  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;
  @ApiProperty({ type: Number })
  orderCount!: number;
  @ApiProperty({ type: Number })
  totalSpent!: number;
  @ApiProperty({ type: String, nullable: true })
  firstOrderAt!: string | null;
  @ApiProperty({ type: String, nullable: true })
  lastOrderAt!: string | null;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalDepotCustomers2ResponseDto {
  @ApiProperty({ type: [InternalDepotCustomers2CustomersResponseDto] })
  customers!: InternalDepotCustomers2CustomersResponseDto[];
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalCustomerOrdersOrdersResponseDto {
  @ApiProperty({ type: String })
  id!: string;
  @ApiProperty({ type: String })
  orderNumber!: string;
  @ApiProperty({ type: String })
  status!: string;
  @ApiProperty({ type: Number })
  totalIdr!: number;
  @ApiProperty({ type: String })
  placedAt!: string;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalCustomerOrdersResponseDto {
  @ApiProperty({ type: [InternalCustomerOrdersOrdersResponseDto] })
  orders!: InternalCustomerOrdersOrdersResponseDto[];
}

/**
 * CA-3-40 — referral-service asks whether a customer has ever completed an order, so it can
 * hold "pelanggan baru" to what it always claimed.
 */
export class InternalCustomerCompletedResponseDto {
  @ApiProperty({ type: Boolean })
  hasCompleted!: boolean;
  @ApiProperty({ type: String, nullable: true, description: 'REF-03: a completed order of this customer, if any.' })
  orderId!: string | null;
}

/**
 * auth-service asks how many orders a customer still has in flight before it erases the
 * account. Owner decision 2026-10-14: deletion is refused while any are open.
 */
export class InternalCustomerOpenCountResponseDto {
  @ApiProperty({ type: Number })
  openCount!: number;
}

/** auth-service asks before closing a customer account that sits on a staff member's number. */
export class InternalCustomerActivityResponseDto {
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  subscriptions!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class RemindStale2ResponseDto {
  @ApiProperty({ type: Number })
  reminded!: number;
  @ApiProperty({ type: Number, description: 'Targets whose reminder could not be sent.' })
  failed!: number;
  @ApiProperty({
    type: Boolean,
    description:
      'J7: false when the round failed at something and reminded nobody. sweep.sh withholds the scheduler heartbeat on false.',
  })
  ok!: boolean;
}

/** Mirrors the shape `POST /orders/reminders/review` returns. */
export class ReviewRequestSweepResponseDto {
  @ApiProperty({ type: Number, description: 'Customers asked to rate their delivery.' })
  asked!: number;
  @ApiProperty({ type: Number, description: 'Orders another round had already claimed.' })
  skipped!: number;
  @ApiProperty({ type: Number, description: 'Requests that could not be sent.' })
  failed!: number;
  @ApiProperty({
    type: Boolean,
    description: 'False when the round failed at something and asked nobody.',
  })
  ok!: boolean;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalConfirm2ResponseDto {
  @ApiProperty({ type: String })
  orderId!: string;
  @ApiProperty({
    enum: [
      'CREATED',
      'CONFIRMED',
      'PREPARING',
      'DRIVER_ASSIGNED',
      'PICKED_UP',
      'ON_DELIVERY',
      'DELIVERED',
      'COMPLETED',
      'CANCELLED',
      'VOIDED',
    ],
  })
  status!: string;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalRefund2ResponseDto {
  @ApiProperty({ type: String })
  orderId!: string;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class InternalTotal2ResponseDto {
  @ApiProperty({ type: String })
  orderId!: string;
  @ApiProperty({ type: Number })
  total!: number;
  @ApiProperty({ type: Boolean })
  isPickup!: boolean;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class AudienceReach3ResponseDto {
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
  @ApiProperty({ type: Number })
  count!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class SegmentEstimate3ResponseDto {
  @ApiProperty({ type: Number })
  count!: number;
  @ApiProperty({ type: Number, nullable: true })
  recencyDays!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  minOrders!: number | null;
  @ApiProperty({ type: String, nullable: true })
  depotId!: string | null;
}

/** The audience behind a segment estimate — crm's broadcast recipients (design 21d). */
export class InternalSegmentCustomersResponseDto {
  @ApiProperty({ type: [String], format: 'uuid' })
  customerIds!: string[];
  @ApiProperty({
    type: Boolean,
    description:
      'True when the segment outgrew the resolution cap — the list is NOT the whole audience.',
  })
  truncated!: boolean;
}

/** One row of a scheduled revenue report — label, order count, revenue (design 15c). */
export class ExportRowResponseDto {
  @ApiProperty({ description: 'The id the row was grouped by (depot or product id): what a period comparison matches on.' })
  key!: string;
  @ApiProperty({ example: 'Depot Cibubur' })
  label!: string;
  @ApiProperty({ type: Number })
  orders!: number;
  @ApiProperty({ type: Number })
  revenue!: number;
}

export class ReportTableColumnResponseDto {
  @ApiProperty() key!: string;
  @ApiProperty() label!: string;
  @ApiProperty({ enum: ['text', 'int', 'money', 'date', 'percent'] })
  type!: 'text' | 'int' | 'money' | 'date' | 'percent';
}

export class InternalReportTableResponseDto {
  @ApiProperty({ type: [ReportTableColumnResponseDto] })
  columns!: ReportTableColumnResponseDto[];
  /** Each row is aligned to `columns`. */
  @ApiProperty({ type: 'array', items: { type: 'array', items: {} } })
  rows!: (string | number | null)[][];
  /** True when the row cap was hit and the table is missing everything past it. */
  @ApiProperty()
  truncated!: boolean;
}

export class InternalExportRowsResponseDto {
  @ApiProperty({ type: [ExportRowResponseDto] })
  rows!: ExportRowResponseDto[];
  /** True when the row cap was hit and the report is missing everything past it (E-4). */
  @ApiProperty()
  truncated!: boolean;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class Schema3ResponseDto {
  @ApiProperty({ type: [SettingDefResponseDto] })
  defs!: SettingDefResponseDto[];
  @ApiProperty({ type: Object })
  effective!: unknown;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class Discount2ResponseDto {
  @ApiProperty({ type: Number })
  rate!: number;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class ProcessDue2ResponseDto {
  @ApiProperty({ type: Number })
  placed!: number;
  @ApiProperty({ type: Number, description: 'Due plans this round could not place.' })
  failed!: number;
  @ApiProperty({
    type: Boolean,
    description:
      'J7: false when the round failed at something and placed nothing. sweep.sh withholds the scheduler heartbeat on false.',
  })
  ok!: boolean;
}

/** Mirrors `DepotDailyRow` exactly — generated for audit D-6, no field added or removed. */
export class DepotDailyRowResponseDto {
  @ApiProperty({ type: String })
  orderNumber!: string;
  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
  @ApiProperty({ type: String })
  status!: string;
  @ApiProperty({ type: Boolean })
  cancelled!: boolean;
  @ApiProperty({ type: String })
  recipientName!: string;
  @ApiProperty({ type: String, nullable: true })
  driverName!: string | null;
  @ApiProperty({ type: Number })
  gallons!: number;
  @ApiProperty({ type: Number })
  subtotalIdr!: number;
  @ApiProperty({ type: Number })
  deliveryFeeIdr!: number;
  @ApiProperty({ type: Number })
  discountIdr!: number;
  @ApiProperty({ type: Number })
  totalIdr!: number;
  @ApiProperty({ type: Boolean })
  isWalkIn!: boolean;
  @ApiProperty({ type: Boolean })
  isPickup!: boolean;
}

/** Mirrors the inline response shape this route already returns (audit D-6). */
export class PdpErasedResponseDto {
  @ApiProperty({ type: Number })
  erased!: number;
}
