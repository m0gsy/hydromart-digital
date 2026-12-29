import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';

import {
  AuthenticatedUser,
  Can, OwnerCan,
  CurrentUser,
  ImportSummary,
  InternalAuthGuard,
  Public,
  SelfScoped,
} from '@hydromart/platform';

import { AttendanceService, FacePunch } from '../application/services/attendance.service';
import {
  AdjustAttendanceDto,
  DecideAttendanceDto,
  FacePunchDto,
  ListAttendanceDto,
  ManualAttendanceDto,
} from './dto/attendance.dto';
import { decodeBase64Image } from './decode-image';
import { ImportAttendanceDto } from './dto/history-import.dto';
import { Attendance } from '../../prisma/generated/client';
import {
  AttendanceAdjustmentResponseDto,
  AttendanceResponseDto,
  ImportResponseDto,
  ListSelf3ResponseDto,
} from './dto/responses.generated.dto';
import { AttendanceAdjustmentRecord } from '../application/ports/attendance.repository';
import { RetentionReportDto } from './dto/employee.dto';
import { PurgeAttendancePhotosResponseDto } from './dto/attendance.dto';

/** F-005: nobody is told what Google said about their own phone. It would tell them what to hide. */
const toOwner = (row: Attendance): Attendance => ({
  ...row,
  checkInIntegrity: null,
  checkOutIntegrity: null,
});

@ApiTags('HR Attendance')
@ApiBearerAuth()
@Controller({ path: 'attendance', version: '1' })
export class AttendanceController {
  constructor(private readonly attendance: AttendanceService) {}

  // Self-service (PWA): any authenticated staff whose auth account is linked to an
  // employee record. Identity is proven by the face match; ownership by authSubjectId.
  @ApiOkResponse({ type: AttendanceResponseDto })
  @SelfScoped()
  @Post('check-in')
  @ApiOperation({ summary: 'Face check-in (self)' })
  async checkIn(
    @Body() dto: FacePunchDto,
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<Attendance> {
    const row = await this.attendance.checkIn(user, this.toPunch(dto, 'in', user));
    await this.flagDepotDrift(user, res);
    return toOwner(row);
  }

  @ApiOkResponse({ type: AttendanceResponseDto })
  @SelfScoped()
  @Post('check-out')
  @ApiOperation({ summary: 'Face check-out (self)' })
  async checkOut(
    @Body() dto: FacePunchDto,
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<Attendance> {
    const row = await this.attendance.checkOut(user, this.toPunch(dto, 'out', user));
    await this.flagDepotDrift(user, res);
    return toOwner(row);
  }

  @ApiOkResponse({ type: ListSelf3ResponseDto })
  @SelfScoped()
  @Get('me')
  @ApiOperation({ summary: 'My attendance log (self)' })
  async listSelf(@Query() query: ListAttendanceDto, @CurrentUser() user: AuthenticatedUser): Promise<{ rows: Attendance[]; total: number; page: number; pageSize: number }> {
    const list = await this.attendance.listSelf(user, query);
    return { ...list, rows: list.rows.map(toOwner) };
  }

  @ApiOkResponse({ type: ListSelf3ResponseDto })
  @Get()
  @Can('hrView')
  @ApiOperation({ summary: 'Attendance log (depot-scoped for depot roles)' })
  list(@Query() query: ListAttendanceDto, @CurrentUser() user: AuthenticatedUser): Promise<{ rows: Attendance[]; total: number; page: number; pageSize: number }> {
    return this.attendance.list(user, query);
  }

  @ApiOkResponse({ type: ImportResponseDto })
  @Post('import')
  @HttpCode(200)
  @Can('hrAdmin')
  @OwnerCan('ownerStaff')
  @ApiOperation({ summary: 'Bulk-load past attendance from a spreadsheet (HR)' })
  import(@Body() dto: ImportAttendanceDto, @CurrentUser() user: AuthenticatedUser): Promise<ImportSummary> {
    return this.attendance.importHistory(user, dto.rows);
  }

  @ApiOkResponse({ type: AttendanceResponseDto })
  @Post('manual')
  @Can('hrAdmin')
  @OwnerCan('ownerStaff')
  @ApiOperation({ summary: 'Manual attendance entry (LEAVE/HOLIDAY/ABSENT) for a day' })
  createManual(@Body() dto: ManualAttendanceDto, @CurrentUser() user: AuthenticatedUser): Promise<Attendance> {
    return this.attendance.createManual(user, dto);
  }

  /**
   * CA-1-24: the corrections filed against one attendance row, newest first.
   *
   * `hrAdmin`, the same capability that may MAKE a correction — reading who changed
   * somebody's attendance and why is no less sensitive than making the change.
   */
  @ApiOkResponse({ type: AttendanceAdjustmentResponseDto, isArray: true })
  @Get(':id/adjustments')
  @Can('hrAdmin')
  @OwnerCan('ownerStaff')
  @ApiOperation({ summary: 'Corrections filed against one attendance row (audited trail)' })
  adjustments(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<AttendanceAdjustmentRecord[]> {
    return this.attendance.listAdjustments(user, id);
  }

  /**
   * CA-1-66: the selfie the punch was accepted on.
   *
   * `hrView`, like every other read of somebody's attendance, and never cached — the same
   * rule the document route follows, for the same reason: a face frame is personal data
   * under UU 27/2022 and must not survive in a proxy or a WebView cache.
   */
  @ApiOkResponse({
    description: 'The stored check-in/check-out frame.',
    content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } },
  })
  @Get(':id/photo/:which')
  @Can('hrView')
  @Header('Cache-Control', 'no-store, private')
  @ApiOperation({ summary: 'The face frame captured with a punch (authenticated; never cached)' })
  async photo(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('which') which: string,
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    if (which !== 'in' && which !== 'out') {
      throw new BadRequestException('Foto absensi hanya "in" atau "out"');
    }
    const { body, contentType } = await this.attendance.photo(user, id, which);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `inline; filename="absensi-${which}"`);
    return new StreamableFile(body);
  }

  @ApiOkResponse({ type: AttendanceResponseDto })
  @Patch(':id/adjust')
  @Can('hrAdmin')
  @OwnerCan('ownerStaff')
  @ApiOperation({ summary: 'Correct an attendance row (audited)' })
  adjust(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdjustAttendanceDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<Attendance> {
    return this.attendance.adjust(user, id, dto);
  }

  @ApiOkResponse({ type: AttendanceResponseDto })
  @Patch(':id/decide')
  @Can('hrAdmin')
  @OwnerCan('ownerStaff')
  @ApiOperation({ summary: 'Approve or reject an offline punch waiting for HR (audited)' })
  decide(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideAttendanceDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<Attendance> {
    return this.attendance.decide(user, id, dto.decision, dto.note);
  }

  /** Header the app listens for: its token names a depot the person no longer works at. */
  private async flagDepotDrift(user: AuthenticatedUser, res?: Response): Promise<void> {
    if (!res) return;
    const drift = await this.attendance.depotDrift(user);
    if (drift) res.setHeader('x-hm-depot-changed', drift);
  }

  private toPunch(dto: FacePunchDto, mode: 'in' | 'out', user: AuthenticatedUser): FacePunch {
    return {
      image: decodeBase64Image(dto.image),
      photoUrl: dto.photoUrl ?? null,
      lat: dto.lat,
      lng: dto.lng,
      accuracyM: dto.accuracyM ?? null,
      altitudeM: dto.altitudeM ?? null,
      headingDeg: dto.headingDeg ?? null,
      locationChecked: dto.locationChecked === true,
      capturedAt: dto.capturedAt ? new Date(dto.capturedAt) : null,
      integrity: dto.integrityToken
        ? {
            token: dto.integrityToken,
            // The order the app binds them in: `run` in apps/web/src/lib/offline-queue.ts.
            boundTo: [user.sub, mode, dto.capturedAt ?? '', dto.lat, dto.lng, dto.image],
          }
        : null,
    };
  }

  /**
   * HR-4: the retention sweep admin-service drives, same internal-key shape as the employee
   * retention routes. Deletes the stored selfie and clears the column; the attendance row,
   * its hours and its match score stay — they are payroll evidence, the face is not.
   */
  @ApiOkResponse({ type: PurgeAttendancePhotosResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/retention-photos')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete attendance selfies older than the cutoff (internal)' })
  purgePhotos(@Body() dto: RetentionReportDto): Promise<{ purged: number }> {
    return this.attendance.purgePhotosOlderThan(new Date(dto.cutoff));
  }
}

