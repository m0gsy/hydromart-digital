import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { AuthenticatedUser, Can, CurrentUser } from '@hydromart/platform';

import { CourierPayoutService } from '../application/services/courier-payout.service';
import { CourierWithdrawalRecord } from '../application/ports/courier-withdrawal.repository';
import { PayoutService, PendingPayout } from '../application/services/payout.service';
import { HqPayoutExportService } from '../application/services/hq-payout-export.service';
import { HqReleaseService, ReleaseRequestView } from '../application/services/hq-release.service';
import { PayoutBankAccountService } from '../application/services/bank-account.service';
import { PayoutBankAccountRecord } from '../application/ports/bank-account.repository';
import { ReleaseRequestRecord } from '../application/ports/release-request.repository';
import { WithdrawalRecord } from '../domain/ledger';
import {
  BankAccountResponseDto,
  RejectBankAccountDto,
  VerifyBankAccountDto,
  ReleasePayoutDto,
  ReleaseRequestResponseDto,
  RejectReleaseDto,
  SettleWithdrawalDto,
} from './dto/payout.dto';
import {
  CourierWithdrawalResponseDto,
  PendingPayoutResponseDto,
  WithdrawalResponseDto,
} from './dto/responses.generated.dto';

/**
 * HQ payout-release queue (design 6a, right panel). Cross-owner, HQ-only: FINANCE +
 * SUPER_ADMIN — gated directly on the roles (this network view is not part of the
 * owner-scoped `payout` capability, which stays FRANCHISE_OWNER-only).
 */
@ApiTags('Payout (HQ)')
@ApiBearerAuth()
@Can('hqPayout')
@Controller({ path: 'payout/hq', version: '1' })
export class HqPayoutController {
  constructor(
    private readonly payout: PayoutService,
    private readonly courierPayout: CourierPayoutService,
    private readonly releases: HqReleaseService,
    private readonly bankAccounts: PayoutBankAccountService,
    private readonly exporter: HqPayoutExportService,
  ) {}

  /*
   * PYO-3 — head office checks a destination before anything is sent to it.
   *
   * Reading the queue is `hqPayoutRead` (head office watches it); deciding is `hqPayout`,
   * the same split every money surface here makes. Verifying is not the release itself, so
   * it deliberately does NOT need the second-approver capability.
   */
  @ApiOkResponse({ type: BankAccountResponseDto, isArray: true })
  @Can('hqPayoutRead')
  @Get('bank-accounts')
  @ApiOperation({ summary: 'Payout destinations waiting to be checked, oldest first' })
  pendingBankAccounts(): Promise<PayoutBankAccountRecord[]> {
    return this.bankAccounts.listByStatus('PENDING');
  }

  @ApiOkResponse({ type: BankAccountResponseDto })
  @Post('bank-accounts/:id/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm a payout destination; withdrawals may use it from now on' })
  verifyBankAccount(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VerifyBankAccountDto,
  ): Promise<PayoutBankAccountRecord> {
    return this.bankAccounts.decide(id, user.sub, true, null, dto?.seenUpdatedAt);
  }

  @ApiOkResponse({ type: BankAccountResponseDto })
  @Post('bank-accounts/:id/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refuse a payout destination, with a reason the owner can act on' })
  rejectBankAccount(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectBankAccountDto,
  ): Promise<PayoutBankAccountRecord> {
    return this.bankAccounts.decide(id, user.sub, false, dto.reason ?? null, dto.seenUpdatedAt);
  }

  // Same read as `owner/:ownerId` below, for the whole network instead of one owner — so it
  // carries the same capability. Inheriting the class-level `hqPayout` (FINANCE) meant
  // HEAD_OFFICE, whose own console shows this queue on /hq/payments and /hq/franchise, got
  // a 403 on the LIST while being explicitly allowed the per-owner form of the same figures.
  // Releasing money stays FINANCE/SUPER_ADMIN, which is what `hqPayout` is actually for.
  @ApiOkResponse({ type: PendingPayoutResponseDto, isArray: true })
  @Can('hqPayoutRead')
  @Get('pending')
  @ApiOperation({ summary: 'Owners across the network with a positive balance awaiting release' })
  pending(): Promise<PendingPayout[]> {
    return this.payout.pendingPayouts();
  }

  // Read-only single-owner balance for the HQ depot-detail payout card. HEAD_OFFICE also
  // reads it (depot admins view depot detail); release stays FINANCE/SUPER_ADMIN only.
  @ApiOkResponse({ type: PendingPayoutResponseDto })
  @Can('hqPayoutRead')
  @Get('owner/:ownerId')
  @ApiOperation({ summary: "One franchise owner's available balance + next release date" })
  ownerBalance(@Param('ownerId', ParseUUIDPipe) ownerId: string): Promise<PendingPayout> {
    return this.payout.availableForOwner(ownerId);
  }

  /*
   * PYO-2 (owner decision 2026-09-17): this no longer moves money. It REQUESTS the release;
   * a DIREKTUR or SUPER_ADMIN who is not the requester approves it below, and the existing
   * release path runs only then.
   */
  @ApiOkResponse({ type: ReleaseRequestResponseDto })
  @Post('release')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: "Request the release of an owner's balance (needs a second approver)" })
  release(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ReleasePayoutDto,
  ): Promise<ReleaseRequestRecord> {
    return this.releases.request(dto.franchiseOwnerId, dto.bankAccountRef, user.sub);
  }

  @ApiOkResponse({ type: ReleaseRequestResponseDto, isArray: true })
  @Can('hqPayoutRead')
  @Get('release-requests')
  @ApiOperation({ summary: 'Release requests waiting for approval, oldest first' })
  releaseRequests(): Promise<ReleaseRequestView[]> {
    return this.releases.listPending();
  }

  @ApiOkResponse({ type: ReleaseRequestResponseDto })
  @Can('hqPayoutApprove')
  @Post('release-requests/:id/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve a release someone else requested; the money moves now' })
  approveRelease(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ReleaseRequestRecord> {
    return this.releases.approve(id, user.sub);
  }

  @ApiOkResponse({ type: ReleaseRequestResponseDto })
  @Can('hqPayoutApprove')
  @Post('release-requests/:id/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject a release request; nothing moves' })
  rejectRelease(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectReleaseDto,
  ): Promise<ReleaseRequestRecord> {
    return this.releases.reject(id, user.sub, dto.reason ?? null);
  }

  /*
   * The way out of PROCESSING — six routes that did not exist.
   *
   * `WithdrawalStatus` has had PAID and FAILED since the first migration, and no code in
   * this service ever wrote either. So `release` above, and every courier tapping "Tarik
   * saldo", created a row that could never leave PROCESSING while its debit had already
   * left the balance. Finance had a queue with no way to answer it, and a rejected transfer
   * kept the money it never delivered.
   *
   * Reading the queue is `hqPayoutRead` (head office watches it); answering it stays
   * `hqPayout` — FINANCE and SUPER_ADMIN — the same split `pending` above already makes,
   * because settling is what moves money.
   */
  @ApiOkResponse({ type: WithdrawalResponseDto, isArray: true })
  @Can('hqPayoutRead')
  @Get('withdrawals/processing')
  @ApiOperation({ summary: 'Franchise withdrawals awaiting a bank result, oldest first' })
  processingWithdrawals(): Promise<WithdrawalRecord[]> {
    return this.payout.listProcessingWithdrawals();
  }

  @ApiOkResponse({ type: CourierWithdrawalResponseDto, isArray: true })
  @Can('hqPayoutRead')
  @Get('courier-withdrawals/processing')
  @ApiOperation({ summary: 'Courier withdrawals awaiting a bank result, oldest first' })
  processingCourierWithdrawals(): Promise<CourierWithdrawalRecord[]> {
    return this.courierPayout.listProcessingWithdrawals();
  }

  /**
   * PPA-15: the transfer worklist as a file, verified account numbers included. `hqPayout`
   * (the class default), not `hqPayoutRead`: full account numbers are what pays, so reading
   * them is the deciding role's. Audited per download.
   */
  @ApiOkResponse({ description: 'text/csv' })
  @Get('withdrawals/processing/export.csv')
  @ApiOperation({ summary: 'CSV of every PROCESSING withdrawal with its verified bank account' })
  async exportProcessing(
    @CurrentUser() user: AuthenticatedUser,
    @Res() res: Response,
  ): Promise<void> {
    const csv = await this.exporter.processingCsv(user.sub);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="penarikan-processing.csv"');
    res.setHeader('Cache-Control', 'no-store');
    res.send('﻿' + csv); // UTF-8 BOM so Excel reads it correctly
  }

  @ApiOkResponse({ type: WithdrawalResponseDto })
  @Post('withdrawals/:id/paid')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'The bank transfer cleared: PROCESSING → PAID' })
  markWithdrawalPaid(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WithdrawalRecord> {
    return this.payout.settleWithdrawal(id, 'PAID', user.sub);
  }

  @ApiOkResponse({ type: WithdrawalResponseDto })
  @Post('withdrawals/:id/failed')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'The bank rejected the transfer: PROCESSING → FAILED, and the balance comes back',
  })
  markWithdrawalFailed(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SettleWithdrawalDto,
  ): Promise<WithdrawalRecord> {
    return this.payout.settleWithdrawal(id, 'FAILED', user.sub, dto.reason);
  }

  @ApiOkResponse({ type: CourierWithdrawalResponseDto })
  @Post('courier-withdrawals/:id/paid')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "The courier's transfer cleared: PROCESSING → PAID" })
  markCourierWithdrawalPaid(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<CourierWithdrawalRecord> {
    return this.courierPayout.settleWithdrawal(id, 'PAID', user.sub);
  }

  @ApiOkResponse({ type: CourierWithdrawalResponseDto })
  @Post('courier-withdrawals/:id/failed')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "The bank rejected the courier's transfer: FAILED, and the balance comes back",
  })
  markCourierWithdrawalFailed(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SettleWithdrawalDto,
  ): Promise<CourierWithdrawalRecord> {
    return this.courierPayout.settleWithdrawal(id, 'FAILED', user.sub, dto.reason);
  }
}
