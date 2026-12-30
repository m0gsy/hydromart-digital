import { Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';

import { InternalAuthGuard, Public } from '@hydromart/platform';

import { LoanRequestService } from '../application/services/loan-request.service';
import { ApprovedLoanRequestsQueryDto, PendingLoanRequestsQueryDto } from './dto/loan-request.dto';

/**
 * HR-15: the scheduler's half of the kasbon requests. Its own file (and class) so the route reads as
 * `loan-requests/internal/...` exactly, beside - not inside - the `loan-requests/me` self controller.
 */
@ApiTags('HR Kasbon')
@Controller({ path: 'loan-requests', version: '1' })
export class LoanRequestInternalController {
  constructor(private readonly requests: LoanRequestService) {}

  @ApiOkResponse({ description: '{ reopened } - approvals handed back to PENDING' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/reopen-orphaned')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reopen approved kasbon requests that have no loan (internal service auth)' })
  reopenOrphaned(): Promise<{ reopened: number }> {
    return this.requests.reopenOrphaned();
  }

  /**
   * The depot cash book's kasbon line. Internal key: the caller is depot-service, which has
   * already checked that the reader may see this depot's money.
   */
  @ApiOkResponse({ description: '{ items: [{ id, employeeName, amountIdr, decidedAt, decidedBy }] }' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/approved')
  @ApiOperation({ summary: "One depot's kasbon approved in a window, oldest first (internal service auth)" })
  async approved(@Query() q: ApprovedLoanRequestsQueryDto): Promise<{
    items: Awaited<ReturnType<LoanRequestService['approvedIn']>>;
  }> {
    return { items: await this.requests.approvedIn(q.depotId, new Date(q.from), new Date(q.to)) };
  }

  /**
   * The closing report's "still waiting": the kasbon requests one depot has not decided yet.
   * Internal key, for the same reason as the read above.
   */
  @ApiOkResponse({
    description:
      '{ items: [{ id, employeeName, amountIdr, createdAt }], truncated }; truncated = more than 200 are waiting.',
  })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/pending')
  @ApiOperation({ summary: "One depot's kasbon requests still waiting, oldest first (internal service auth)" })
  pending(@Query() q: PendingLoanRequestsQueryDto): ReturnType<LoanRequestService['pendingFor']> {
    return this.requests.pendingFor(q.depotId);
  }
}
