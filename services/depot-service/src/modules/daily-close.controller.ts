import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import type { Response } from 'express';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { AuthenticatedUser, Can, CurrentUser, OwnerCan, assertDepotAccess } from '@hydromart/platform';

import { ClosingService, ClosingView } from '../application/services/closing.service';
import { DailyCloseService, DailyCloseView } from '../application/services/daily-close.service';
import { DailyCloseRecord } from '../application/ports/daily-close.repository';
import { STOCK_ITEMS, StockItem } from '../domain/closing';
import {
  DailyCloseRecordResponseDto,
  DailyCloseViewResponseDto,
} from './dto/responses.generated.dto';

/**
 * D-2: a DAY, not any instant. `@IsISO8601()` accepted `2026-08-04T09:00:00Z`, which
 * `close()` carried as far as the `closes.find()` lookup before the window rejected the
 * shape — and `reopen()` never validated it at all. The unique key is
 * `(depotId, businessDate)` on the string itself, so two spellings of one day are two rows.
 */
const BUSINESS_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** One item's physical count at close, and the goods that came in during the day. Blank = not counted. */
export class StockCountDto {
  @IsIn(STOCK_ITEMS as unknown as string[])
  item!: StockItem;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  counted?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  received?: number;
}

/**
 * What the closing screen adds to a close (owner decision 2026-12-30): the cash handed in and
 * the stock count. Whole rupiah, never negative: a depot that is owed hands in nothing.
 */
export class CloseInputsDto {
  @IsInt()
  @Min(0)
  @Max(1_000_000_000)
  depositedCashIdr!: number;

  @IsArray()
  @ArrayMaxSize(STOCK_ITEMS.length)
  // One row per item: two counts of the same thing are two answers.
  @ArrayUnique((row: StockCountDto) => row.item)
  @ValidateNested({ each: true })
  @Type(() => StockCountDto)
  stock!: StockCountDto[];

  /**
   * The cash to hand in the screen showed. Sent so that a close is refused (409) when the figure
   * moved between the screen and this request. It can be negative: more left the till than came
   * in. Optional: a client from before this check sends none.
   */
  @IsOptional()
  @IsInt()
  @Min(-1_000_000_000)
  @Max(1_000_000_000)
  seenExpectedIdr?: number;
}

export class CloseDayDto {
  @Matches(BUSINESS_DAY, { message: 'businessDate wajib YYYY-MM-DD' })
  businessDate!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /** Absent from an app build that predates the closing screen: only such a build may leave it out. */
  @IsOptional()
  // An object and nothing else: a list would pass the nested check with no cash figure in it.
  @IsObject()
  @ValidateNested()
  @Type(() => CloseInputsDto)
  closing?: CloseInputsDto;
}

/** App 1.29.1, the first build with the closing screen. */
const FIRST_BUILD_WITH_CLOSING_SCREEN = 16601;

export class DayQueryDto {
  @Matches(BUSINESS_DAY, { message: 'businessDate wajib YYYY-MM-DD' })
  businessDate!: string;
}

/**
 * "Tutup buku" — a depot declaring one day counted (design 2d, the button that used to do
 * nothing).
 *
 * Closing is the depot's own leadership: they counted the drawer. Reopening is head office,
 * because a depot that can reopen its own books can rewrite a total it already signed off.
 * A franchise owner is the exception (owner, 2026-12-29): the books of their depot are their own.
 */
@ApiTags('Daily close')
@ApiBearerAuth()
@Controller({ path: 'depots/:depotId/daily-close', version: '1' })
export class DailyCloseController {
  constructor(
    private readonly dailyClose: DailyCloseService,
    private readonly closing: ClosingService,
  ) {}

  /**
   * The nightly closing report (spec 2026-12-30-closing-report-design.md): the sheet frozen when
   * the day was closed, or the day as it stands while it is open. `dailyClose` holds
   * KEPALA_DEPOT, who reads their own depot only: the service checks the depot against the
   * caller, and the scope guard reads `depotId` from the path.
   */
  @ApiOkResponse({
    description:
      '`{ frozen, close, report }`: report is the ClosingReport; frozen = stored at close, else composed now.',
  })
  @Get('report')
  @Can('dailyClose')
  @ApiOperation({ summary: "A depot's closing report for one day" })
  report(
    @Param('depotId', ParseUUIDPipe) depotId: string,
    @Query() query: DayQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ClosingView> {
    return this.closing.view(user, depotId, query.businessDate);
  }

  /**
   * The same report as a printable PDF. Gated exactly like the report above, and for the same
   * reason: it carries every buyer's name for the day.
   */
  @ApiOkResponse({
    description: 'The closing report as a PDF.',
    content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
  })
  @Get('report/pdf')
  @Can('dailyClose')
  @ApiOperation({ summary: "A depot's closing report for one day, as a printable PDF sheet" })
  async reportPdf(
    @Param('depotId', ParseUUIDPipe) depotId: string,
    @Query() query: DayQueryDto,
    @CurrentUser() user: AuthenticatedUser,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.closing.pdf(user, depotId, query.businessDate);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="closing-${query.businessDate}.pdf"`);
    res.send(file);
  }

  @ApiOkResponse({ type: DailyCloseViewResponseDto })
  @Get()
  @Can('dailyClose')
  @ApiOperation({ summary: "Whether a depot's day is closed, and what arrived after" })
  get(
    @Param('depotId', ParseUUIDPipe) depotId: string,
    @Query() query: DayQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DailyCloseView> {
    return this.dailyClose.get(user, depotId, query.businessDate);
  }

  @ApiOkResponse({ type: DailyCloseRecordResponseDto })
  @Post()
  @Can('dailyClose')
  @ApiOperation({ summary: "Close a depot's books for one day" })
  close(
    @Param('depotId', ParseUUIDPipe) depotId: string,
    @Body() dto: CloseDayDto,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-app-version') appVersion?: string,
  ): Promise<DailyCloseRecord> {
    // A phone keeps the screens it was installed with, so an older app has nowhere to type the
    // figure and closes as it always did. The website and every newer app must send it.
    const olderApp = /^\d+$/.test(appVersion ?? '') && Number(appVersion) < FIRST_BUILD_WITH_CLOSING_SCREEN;
    if (!dto.closing && !olderApp) {
      throw new BadRequestException('Uang yang disetor belum diisi. Tutup hari dari layar Closing.');
    }
    return this.dailyClose.close(user, depotId, dto.businessDate, dto.note ?? null, dto.closing ?? null);
  }

  @ApiOkResponse({ type: DailyCloseRecordResponseDto })
  @Post('reopen')
  @Can('dailyCloseReopen')
  @OwnerCan('ownerMoney')
  @ApiOperation({ summary: 'Reopen a closed day (head office, or the owner of the depot)' })
  reopen(
    @Param('depotId', ParseUUIDPipe) depotId: string,
    @Body() dto: DayQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DailyCloseRecord> {
    assertDepotAccess(user, depotId);
    return this.dailyClose.reopen(depotId, dto.businessDate, user.sub);
  }
}
