import { Module, OnApplicationBootstrap, Provider } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';

import {
  AUDIT_MUTATION_SINK,
  JwtAuthGuard,
  RolesGuard,
  DepotScopeGuard,
  SettingsCache,
  httpAccountNameResolver,
} from '@hydromart/platform';

import { DepotConfigService } from '../config/depot-config.service';
import { DEPOT_TOKENS } from '../application/tokens';
import { SETTINGS_REPOSITORY, SettingsRepository } from '../application/ports/settings.repository';
import { SettingsService } from '../application/services/settings.service';
import { DepotService } from '../application/services/depot.service';
import { HoldReconcileService } from '../application/services/hold-reconcile.service';
import { InventoryService } from '../application/services/inventory.service';
import { AiStockService } from '../application/services/ai-stock.service';
import { AI_STOCK_REPOSITORY } from '../application/ports/ai-stock.repository';
import { AiStockPrismaRepository } from '../infrastructure/prisma/ai-stock.prisma.repository';
import { AiStockController } from './ai-stock.controller';
import { AiQueuesService } from '../application/services/ai-queues.service';
import { AI_QUEUES_REPOSITORY } from '../application/ports/ai-queues.repository';
import { AiQueuesPrismaRepository } from '../infrastructure/prisma/ai-queues.prisma.repository';
import { AiQueuesController } from './ai-queues.controller';
import { MaintenanceInternalController } from './maintenance-internal.controller';
import { ComplianceInternalController } from './compliance-internal.controller';
import { QualityHoldController } from './quality-hold.controller';
import { QualityHoldService } from '../application/services/quality-hold.service';
import { QualityHoldPrismaRepository } from '../infrastructure/prisma/quality-hold.prisma.repository';
import { PricingService } from '../application/services/pricing.service';
import { GallonReturnService } from '../application/services/gallon-return.service';
import { GallonIssueService } from '../application/services/gallon-issue.service';
import { GallonNetworkService } from '../application/services/gallon-network.service';
import { GallonReminderService } from '../application/services/gallon-reminder.service';
import { FranchiseApplicationService } from '../application/services/franchise-application.service';
import { EventRelayService } from '../application/services/event-relay.service';
import { PriceOverrideService } from '../application/services/price-override.service';
import { IncidentService } from '../application/services/incident.service';
import { ApprovalService } from '../application/services/approval.service';
import { SupplierService } from '../application/services/supplier.service';
import { LegalEntityService } from '../application/services/legal-entity.service';
import { PurchaseOrderService } from '../application/services/purchase-order.service';
import { RosterService } from '../application/services/roster.service';
import { DepotFixedCostService } from '../application/services/depot-fixed-cost.service';
import { DepotTargetService } from '../application/services/depot-target.service';
import { DepotCostsService } from '../application/services/depot-costs.service';
import { DepotGovernanceService } from '../application/services/depot-governance.service';
import { ReportTableService } from '../application/services/report-table.service';
import { CashbookService } from '../application/services/cashbook.service';
import { CashDayService } from '../application/services/cash-day.service';
import { ClosingService } from '../application/services/closing.service';
import { ClosingReminderService } from '../application/services/closing-reminder.service';
import { ClosingNotifierHttpAdapter } from '../infrastructure/http/closing-notifier.http.adapter';
import { ClosingInternalController } from './closing-internal.controller';
import { CashierShiftService } from '../application/services/cashier-shift.service';
import { DailyCloseService } from '../application/services/daily-close.service';
import { DAILY_CLOSE_REPOSITORY } from '../application/ports/daily-close.repository';
import { MonthlyCloseService } from '../application/services/monthly-close.service';
import { MONTHLY_CLOSE_REPOSITORY } from '../application/ports/monthly-close.repository';
import { COURIER_COD_PORT } from '../application/ports/courier-cod.port';
import { DailyClosePrismaRepository } from '../infrastructure/prisma/daily-close.prisma.repository';
import { MonthlyClosePrismaRepository } from '../infrastructure/prisma/monthly-close.prisma.repository';
import { CourierCodHttpAdapter } from '../infrastructure/http/courier-cod.http.adapter';
import { OrderSubscriptionHttpAdapter } from '../infrastructure/http/order-subscription.http.adapter';
import { MeterVolumeHttpAdapter } from '../infrastructure/http/meter-volume.http.adapter';
import { OrderLedgerHttpAdapter } from '../infrastructure/http/order-ledger.http.adapter';
import { OrderStatusHttpAdapter } from '../infrastructure/http/order-status.http.adapter';
import { DisputeService } from '../application/services/dispute.service';
import { DisputeRefundHttpAdapter } from '../infrastructure/http/dispute-refund.http.adapter';
import { MaintenanceService } from '../application/services/maintenance.service';
import { WholesaleTierService } from '../application/services/wholesale-tier.service';
import { SubscriptionService } from '../application/services/subscription.service';
import { HuddleService } from '../application/services/huddle.service';
import { HandoverService } from '../application/services/handover.service';
import { OperationalReportService } from '../application/services/operational-report.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { DepotPrismaRepository } from '../infrastructure/prisma/depot.prisma.repository';
import { DepotDeactivationPrismaProbe } from '../infrastructure/prisma/depot-deactivation.prisma.probe';
import { InventoryPrismaRepository } from '../infrastructure/prisma/inventory.prisma.repository';
// CA-2-54: stock moving between two depots, in two steps.
import { StockTransferPrismaRepository } from '../infrastructure/prisma/stock-transfer.prisma.repository';
import { StockTransferService } from '../application/services/stock-transfer.service';
import { StockTransferController } from './stock-transfer.controller';
import { PricingRulePrismaRepository } from '../infrastructure/prisma/pricing-rule.prisma.repository';
import { GallonReturnPrismaRepository } from '../infrastructure/prisma/gallon-return.prisma.repository';
import { GallonIssuePrismaRepository } from '../infrastructure/prisma/gallon-issue.prisma.repository';
import { GallonReminderPrismaRepository } from '../infrastructure/prisma/gallon-reminder.prisma.repository';
import { CustomerContactHttpAdapter } from '../infrastructure/http/customer-contact.http.adapter';
import { CustomerNotificationHttpAdapter } from '../infrastructure/http/customer-notification.http.adapter';
import { FranchiseApplicationPrismaRepository } from '../infrastructure/prisma/franchise-application.prisma.repository';
import { EventOutboxPrismaRepository } from '../infrastructure/prisma/event-outbox.prisma.repository';
import { EventPublisherHttpAdapter } from '../infrastructure/http/event-publisher.http.adapter';
import { PriceOverrideProposalPrismaRepository } from '../infrastructure/prisma/price-override-proposal.prisma.repository';
import { IncidentPrismaRepository } from '../infrastructure/prisma/incident.prisma.repository';
import { ApprovalPrismaRepository } from '../infrastructure/prisma/approval.prisma.repository';
import { PendingApprovalsPrismaReader } from '../infrastructure/prisma/pending-approvals.prisma.reader';
import { SupplierPrismaRepository } from '../infrastructure/prisma/supplier.prisma.repository';
import { LegalEntityPrismaRepository } from '../infrastructure/prisma/legal-entity.prisma.repository';
import { PurchaseOrderPrismaRepository } from '../infrastructure/prisma/purchase-order.prisma.repository';
import { RosterPrismaRepository } from '../infrastructure/prisma/roster.prisma.repository';
import { DepotFixedCostPrismaRepository } from '../infrastructure/prisma/depot-fixed-cost.prisma.repository';
import { DepotTargetPrismaRepository } from '../infrastructure/prisma/depot-target.prisma.repository';
import { CashbookPrismaRepository } from '../infrastructure/prisma/cashbook.prisma.repository';
import { DisputePrismaRepository } from '../infrastructure/prisma/dispute.prisma.repository';
import { MaintenancePrismaRepository } from '../infrastructure/prisma/maintenance.prisma.repository';
import { WholesaleTierPrismaRepository } from '../infrastructure/prisma/wholesale-tier.prisma.repository';
import { SubscriptionPrismaRepository } from '../infrastructure/prisma/subscription.prisma.repository';
import { HuddlePrismaRepository } from '../infrastructure/prisma/huddle.prisma.repository';
import { HandoverPrismaRepository } from '../infrastructure/prisma/handover.prisma.repository';
import { OperationalReportPrismaRepository } from '../infrastructure/prisma/operational-report.prisma.repository';
import { SettingsPrismaRepository } from '../infrastructure/prisma/settings.prisma.repository';
import { HqComplaintHttpAdapter } from '../infrastructure/http/hq-complaint.http.adapter';
import { VisitNotifierHttpAdapter } from '../infrastructure/http/visit-notifier.http.adapter';
import { LowStockAlertHttpAdapter } from '../infrastructure/http/low-stock-alert.http.adapter';
import { PriceOverrideAlertHttpAdapter } from '../infrastructure/http/price-override-alert.http.adapter';
import { ProductCatalogHttpAdapter } from '../infrastructure/http/product-catalog.http.adapter';
import { UntrackedSaleAlertHttpAdapter } from '../infrastructure/http/untracked-sale-alert.http.adapter';
import { OrderNumbersHttpAdapter } from '../infrastructure/http/order-numbers.http.adapter';
import { DepotCashHttpAdapter } from '../infrastructure/http/depot-cash.http.adapter';
import { CashDaySourcesHttpAdapter } from '../infrastructure/http/cash-day-sources.http.adapter';
import { ClosingSourcesHttpAdapter } from '../infrastructure/http/closing-sources.http.adapter';
import { CashierShiftPrismaRepository } from '../infrastructure/prisma/cashier-shift.prisma.repository';
import { LocalDiskStorageAdapter } from '../infrastructure/storage/local-disk-storage.adapter';
import { S3StorageAdapter } from '../infrastructure/storage/s3-storage.adapter';
import { DepotController } from './depot.controller';
import { DepotImportController } from './depot-import.controller';
import { DepotImportService } from '../application/services/depot-import.service';
import { HierarchyController } from './hierarchy.controller';
import { HIERARCHY_REPOSITORY } from '../application/ports/hierarchy.repository';
import { HierarchyPrismaRepository } from '../infrastructure/prisma/hierarchy.prisma.repository';
import { HierarchyService } from '../application/services/hierarchy.service';
import { DepotInventoryController, InventoryController } from './inventory.controller';
import { HoldReconcileController } from './hold-reconcile.controller';
import { PricingController } from './pricing.controller';
import { GallonReturnController } from './gallon-return.controller';
import { DriverGallonReturnController } from './driver-gallon-return.controller';
import { GallonIssueController } from './gallon-issue.controller';
import { GallonNetworkController } from './gallon-network.controller';
import { GallonLedgerController } from './gallon-ledger.controller';
import { GallonLedgerPrismaRepository } from '../infrastructure/prisma/gallon-ledger.prisma.repository';
import { FranchiseApplicationController } from './franchise-application.controller';
import { EventOutboxController } from './event-outbox.controller';
import { AiCrmController, AiCsController, AiDraftController, AiTeamController } from './ai-draft.controller';
import { DepotDraftController } from './depot-draft.controller';
import { DepotAuditSink } from '../infrastructure/http/audit.sink';
import { DepotPriceOverrideController, PriceOverrideController } from './price-override.controller';
import { IncidentController } from './incident.controller';
import { ApprovalController } from './approval.controller';
import { PendingApprovalsController } from './pending-approvals.controller';
import { SupplierController } from './supplier.controller';
import { LegalEntityController } from './legal-entity.controller';
import { PurchaseOrderController } from './purchase-order.controller';
import { RosterController } from './roster.controller';
import { DepotFixedCostController } from './depot-fixed-cost.controller';
import { DepotFixedCostInternalController } from './depot-fixed-cost-internal.controller';
import { DepotTargetController } from './depot-target.controller';
import { DepotTargetInternalController } from './depot-target-internal.controller';
import { CashbookController } from './cashbook.controller';
import { CashierShiftController } from './cashier-shift.controller';
import { DailyCloseController } from './daily-close.controller';
import { MonthlyCloseController } from './monthly-close.controller';
import { DisputeController } from './dispute.controller';
import { MaintenanceController } from './maintenance.controller';
import { WholesaleTierController } from './wholesale-tier.controller';
import { SubscriptionController } from './subscription.controller';
import { HuddleController } from './huddle.controller';
import { VisitTemplateController } from './visit-template.controller';
import { VisitController } from './visit.controller';
import { VisitInternalController } from './visit-internal.controller';
import { VisitService } from '../application/services/visit.service';
import { VisitPrismaRepository } from '../infrastructure/prisma/visit.prisma.repository';
import { visitPhotoStorageFor } from '../infrastructure/storage/visit-storage.factory';
import { VisitTemplateService } from '../application/services/visit-template.service';
import { DepotDraftService } from '../application/services/depot-draft.service';
import { DepotDraftPrismaRepository } from '../infrastructure/prisma/depot-draft.prisma.repository';
import { VisitTemplatePrismaRepository } from '../infrastructure/prisma/visit-template.prisma.repository';
import { SopLookupHttpAdapter } from '../infrastructure/http/sop-lookup.http.adapter';
import { HandoverController } from './handover.controller';
import { OperationalReportController } from './operational-report.controller';
import { SettingsController } from './settings.controller';

const providers: Provider[] = [
  PrismaService,
  { provide: SETTINGS_REPOSITORY, useClass: SettingsPrismaRepository },
  { provide: HIERARCHY_REPOSITORY, useClass: HierarchyPrismaRepository },
  HierarchyService,
  {
    provide: SettingsCache,
    useFactory: (repo: SettingsRepository) => new SettingsCache(repo),
    inject: [SETTINGS_REPOSITORY],
  },
  DepotConfigService,
  SettingsService,
  DepotService,
  DepotImportService,
  InventoryService,
  HoldReconcileService,
  { provide: DEPOT_TOKENS.OrderStatus, useClass: OrderStatusHttpAdapter },
  AiStockService,
  { provide: AI_STOCK_REPOSITORY, useClass: AiStockPrismaRepository },
  AiQueuesService,
  { provide: AI_QUEUES_REPOSITORY, useClass: AiQueuesPrismaRepository },
  StockTransferService,
  PricingService,
  GallonReturnService,
  GallonIssueService,
  GallonNetworkService,
  GallonLedgerPrismaRepository,
  GallonReminderService,
  FranchiseApplicationService,
  // HD-7: webhook events (the first: a franchise application was submitted).
  EventRelayService,
  { provide: DEPOT_TOKENS.EventOutbox, useClass: EventOutboxPrismaRepository },
  { provide: DEPOT_TOKENS.EventTransport, useClass: EventPublisherHttpAdapter },
  PriceOverrideService,
  IncidentService,
  ApprovalService,
  SupplierService,
  LegalEntityService,
  PurchaseOrderService,
  RosterService,
  DepotTargetService,
  DepotFixedCostService,
  CashbookService,
  CashDayService,
  ClosingService,
  ClosingReminderService,
  DepotCostsService,
  DepotGovernanceService,
  ReportTableService,
  CashierShiftService,
  DailyCloseService,
  MonthlyCloseService,
  DisputeService,
  // CA-2-39: resolving a dispute as REFUND queues the refund. Fails CLOSED — see the port.
  { provide: DEPOT_TOKENS.DisputeRefund, useClass: DisputeRefundHttpAdapter },
  MaintenanceService,
  QualityHoldService,
  WholesaleTierService,
  SubscriptionService,
  HuddleService,
  VisitTemplateService,
  DepotDraftService,
  VisitService,
  HandoverService,
  OperationalReportService,
  { provide: DEPOT_TOKENS.DepotRepository, useClass: DepotPrismaRepository },
  { provide: DEPOT_TOKENS.DeactivationProbe, useClass: DepotDeactivationPrismaProbe },
  {
    provide: DEPOT_TOKENS.AccountNames,
    inject: [DepotConfigService],
    useFactory: (config: DepotConfigService) =>
      httpAccountNameResolver({
        authServiceUrl: config.authServiceUrl,
        internalKey: config.internalServiceKey,
      }),
  },
  { provide: DEPOT_TOKENS.InventoryRepository, useClass: InventoryPrismaRepository },
  { provide: DEPOT_TOKENS.StockTransferRepository, useClass: StockTransferPrismaRepository },
  { provide: DEPOT_TOKENS.PricingRuleRepository, useClass: PricingRulePrismaRepository },
  { provide: DEPOT_TOKENS.GallonReturnRepository, useClass: GallonReturnPrismaRepository },
  { provide: DEPOT_TOKENS.GallonIssueRepository, useClass: GallonIssuePrismaRepository },
  { provide: DEPOT_TOKENS.GallonReminderRepository, useClass: GallonReminderPrismaRepository },
  { provide: DEPOT_TOKENS.CustomerContact, useClass: CustomerContactHttpAdapter },
  { provide: DEPOT_TOKENS.CustomerNotification, useClass: CustomerNotificationHttpAdapter },
  {
    provide: DEPOT_TOKENS.FranchiseApplicationRepository,
    useClass: FranchiseApplicationPrismaRepository,
  },
  {
    provide: DEPOT_TOKENS.PriceOverrideProposalRepository,
    useClass: PriceOverrideProposalPrismaRepository,
  },
  { provide: DEPOT_TOKENS.IncidentRepository, useClass: IncidentPrismaRepository },
  { provide: DEPOT_TOKENS.ApprovalRepository, useClass: ApprovalPrismaRepository },
  { provide: DEPOT_TOKENS.PendingApprovalsReader, useClass: PendingApprovalsPrismaReader },
  { provide: DEPOT_TOKENS.SupplierRepository, useClass: SupplierPrismaRepository },
  { provide: DEPOT_TOKENS.LegalEntityRepository, useClass: LegalEntityPrismaRepository },
  { provide: DEPOT_TOKENS.PurchaseOrderRepository, useClass: PurchaseOrderPrismaRepository },
  { provide: DEPOT_TOKENS.RosterRepository, useClass: RosterPrismaRepository },
  { provide: DEPOT_TOKENS.DepotTargetRepository, useClass: DepotTargetPrismaRepository },
  { provide: DEPOT_TOKENS.DepotFixedCostRepository, useClass: DepotFixedCostPrismaRepository },
  { provide: DEPOT_TOKENS.CashbookRepository, useClass: CashbookPrismaRepository },
  { provide: DEPOT_TOKENS.CashierShiftRepository, useClass: CashierShiftPrismaRepository },
  { provide: DAILY_CLOSE_REPOSITORY, useClass: DailyClosePrismaRepository },
  { provide: MONTHLY_CLOSE_REPOSITORY, useClass: MonthlyClosePrismaRepository },
  { provide: COURIER_COD_PORT, useClass: CourierCodHttpAdapter },
  { provide: DEPOT_TOKENS.DisputeRepository, useClass: DisputePrismaRepository },
  { provide: DEPOT_TOKENS.MaintenanceRepository, useClass: MaintenancePrismaRepository },
  { provide: DEPOT_TOKENS.QualityHoldRepository, useClass: QualityHoldPrismaRepository },
  { provide: DEPOT_TOKENS.WholesaleTierRepository, useClass: WholesaleTierPrismaRepository },
  { provide: DEPOT_TOKENS.SubscriptionRepository, useClass: SubscriptionPrismaRepository },
  { provide: DEPOT_TOKENS.OrderSubscriptionPort, useClass: OrderSubscriptionHttpAdapter },
  { provide: DEPOT_TOKENS.OrderLedger, useClass: OrderLedgerHttpAdapter },
  { provide: DEPOT_TOKENS.MeterVolume, useClass: MeterVolumeHttpAdapter },
  { provide: DEPOT_TOKENS.HuddleRepository, useClass: HuddlePrismaRepository },
  { provide: DEPOT_TOKENS.VisitTemplateRepository, useClass: VisitTemplatePrismaRepository },
  { provide: DEPOT_TOKENS.DepotDraftRepository, useClass: DepotDraftPrismaRepository },
  { provide: DEPOT_TOKENS.SopLookup, useClass: SopLookupHttpAdapter },
  { provide: DEPOT_TOKENS.VisitRepository, useClass: VisitPrismaRepository },
  {
    provide: DEPOT_TOKENS.VisitPhotoStorage,
    useFactory: visitPhotoStorageFor,
    inject: [DepotConfigService],
  },
  { provide: DEPOT_TOKENS.HandoverRepository, useClass: HandoverPrismaRepository },
  {
    provide: DEPOT_TOKENS.OperationalReportRepository,
    useClass: OperationalReportPrismaRepository,
  },
  { provide: DEPOT_TOKENS.LowStockAlert, useClass: LowStockAlertHttpAdapter },
  { provide: DEPOT_TOKENS.VisitNotifier, useClass: VisitNotifierHttpAdapter },
  { provide: DEPOT_TOKENS.ClosingNotifier, useClass: ClosingNotifierHttpAdapter },
  { provide: DEPOT_TOKENS.PriceOverrideAlert, useClass: PriceOverrideAlertHttpAdapter },
  { provide: DEPOT_TOKENS.HqComplaint, useClass: HqComplaintHttpAdapter },
  { provide: DEPOT_TOKENS.UntrackedSaleAlert, useClass: UntrackedSaleAlertHttpAdapter },
  { provide: DEPOT_TOKENS.OrderNumbers, useClass: OrderNumbersHttpAdapter },
  { provide: DEPOT_TOKENS.ProductCatalog, useClass: ProductCatalogHttpAdapter },
  { provide: DEPOT_TOKENS.DepotCash, useClass: DepotCashHttpAdapter },
  { provide: DEPOT_TOKENS.CashDaySources, useClass: CashDaySourcesHttpAdapter },
  { provide: DEPOT_TOKENS.ClosingSources, useClass: ClosingSourcesHttpAdapter },
  {
    provide: DEPOT_TOKENS.Storage,
    useFactory: (config: DepotConfigService) =>
      config.storageDriver === 's3'
        ? new S3StorageAdapter(config)
        : new LocalDiskStorageAdapter(config),
    inject: [DepotConfigService],
  },
  // HD-17: the trail AuditMutationsInterceptor writes to, on the AI draft routes.
  { provide: AUDIT_MUTATION_SINK, useClass: DepotAuditSink },
  { provide: APP_GUARD, useClass: JwtAuthGuard },
  { provide: APP_GUARD, useClass: RolesGuard },
  { provide: APP_GUARD, useClass: DepotScopeGuard },
];

@Module({
  imports: [JwtModule.register({})],
  controllers: [
    DepotController,
    DepotImportController,
    HierarchyController,
    DepotInventoryController,
    StockTransferController,
    InventoryController,
    HoldReconcileController,
    PricingController,
    GallonReturnController,
    DriverGallonReturnController,
    GallonIssueController,
    GallonNetworkController,
    GallonLedgerController,
    FranchiseApplicationController,
    EventOutboxController,
    DepotPriceOverrideController,
    AiDraftController,
    AiCrmController,
    AiTeamController,
    AiCsController,
    DepotDraftController,
    PriceOverrideController,
    IncidentController,
    ApprovalController,
    PendingApprovalsController,
    SupplierController,
    LegalEntityController,
    PurchaseOrderController,
    AiStockController,
    AiQueuesController,
    MaintenanceInternalController,
    ComplianceInternalController,
    QualityHoldController,
    RosterController,
    DepotTargetController,
    DepotFixedCostController,
    DepotFixedCostInternalController,
    DepotTargetInternalController,
    CashbookController,
    CashierShiftController,
    DailyCloseController,
    ClosingInternalController,
    MonthlyCloseController,
    DisputeController,
    MaintenanceController,
    WholesaleTierController,
    SubscriptionController,
    HuddleController,
    VisitTemplateController,
    VisitController,
    VisitInternalController,
    HandoverController,
    OperationalReportController,
    SettingsController,
  ],
  providers,
  exports: [PrismaService, DepotConfigService],
})
export class DepotModule implements OnApplicationBootstrap {
  constructor(private readonly settingsCache: SettingsCache) {}

  async onApplicationBootstrap(): Promise<void> {
    // ponytail: fail-open — a boot-time DB hiccup must not crash the service; an
    // empty snapshot just means every getter falls through to its env default
    // (SettingsCache's own documented behavior), and the interval retries anyway.
    await this.settingsCache.refresh().catch(() => {});
    setInterval(() => {
      this.settingsCache.refresh().catch(() => {});
    }, this.settingsCache.ttl).unref();
  }
}
