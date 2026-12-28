import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ConsentService } from '../../application/services/consent.service';
import { DataSubjectService, DataExport } from '../../application/services/data-subject.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Can, Roles } from '@hydromart/platform';
import { AuthenticatedUser } from '../../common/interfaces/authenticated-user';
import { Role } from '../../domain/customer/role.enum';
import {
  ApproveDataSubjectRequestDto,
  CreateDataSubjectRequestDto,
  DataSubjectRequestDto,
  RejectDataSubjectRequestDto,
  RestrictionStateDto,
} from './dto/data-subject.dto';
import { Approve3ResponseDto, DataExportResponseDto } from '../dto/responses.generated.dto';

/**
 * UU PDP tahap 1 (item 13). Customers raise requests; HEAD OFFICE decides them.
 *
 * Nothing here executes on the customer's click — see DataSubjectService for why an
 * automatic delete button is a hijacked account's best weapon.
 */
@ApiTags('PDP')
@ApiBearerAuth()
@Controller({ path: 'account/data-requests', version: '1' })
export class DataSubjectController {
  constructor(
    private readonly requests: DataSubjectService,
    private readonly consents: ConsentService,
  ) {}

  @ApiOkResponse({ type: DataSubjectRequestDto })
  @Roles(Role.CUSTOMER)
  @Post()
  @ApiOperation({
    summary: 'Ask for a copy of your data, a limit on its use, or for your account to be deleted',
  })
  async create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateDataSubjectRequestDto,
  ): Promise<DataSubjectRequestDto> {
    return DataSubjectRequestDto.from(
      await this.requests.request(user.sub, dto.type, dto.reason ?? null),
    );
  }

  @ApiOkResponse({ type: DataSubjectRequestDto, isArray: true })
  @Roles(Role.CUSTOMER)
  @Get('me')
  @ApiOperation({ summary: 'Your own requests and where each one stands' })
  async mine(@CurrentUser() user: AuthenticatedUser): Promise<DataSubjectRequestDto[]> {
    const rows = await this.requests.listMine(user.sub);
    return rows.map((r) => DataSubjectRequestDto.from(r));
  }

  @ApiOkResponse({ type: DataExportResponseDto })
  @Roles(Role.CUSTOMER)
  @Get('me/export')
  @ApiOperation({
    summary: 'Download your data as JSON',
    description:
      'Built on request rather than stored: a saved copy of everything we hold about a person is a second copy to leak.',
  })
  export(@CurrentUser() user: AuthenticatedUser): Promise<DataExport> {
    return this.requests.exportFor(user.sub);
  }

  @ApiOkResponse({ type: RestrictionStateDto })
  @Roles(Role.CUSTOMER)
  @Get('me/restriction')
  @ApiOperation({ summary: 'Whether a processing restriction is in force on your account' })
  async restriction(@CurrentUser() user: AuthenticatedUser): Promise<RestrictionStateDto> {
    const since = await this.consents.restrictedSince(user.sub);
    return { since: since?.toISOString() ?? null };
  }

  @ApiNoContentResponse()
  @Roles(Role.CUSTOMER)
  @Delete('me/restriction')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'End your own processing restriction' })
  liftRestriction(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    return this.requests.liftRestriction(user.sub);
  }

  @ApiOkResponse({ type: DataSubjectRequestDto, isArray: true })
  @Can('pdpRequests')
  @Get()
  @ApiOperation({ summary: 'The PDP queue — pending first, longest wait first' })
  async queue(@Query('status') status?: string): Promise<DataSubjectRequestDto[]> {
    const rows = await this.requests.listForStaff(
      status === 'PENDING' || status === 'COMPLETED' || status === 'REJECTED' ? status : undefined,
    );
    return rows.map((r) => DataSubjectRequestDto.from(r));
  }

  @ApiOkResponse({ type: Approve3ResponseDto })
  @Can('pdpRequests')
  @Post(':id/approve')
  @ApiOperation({
    summary: 'Grant the request',
    description:
      'EXPORT returns the payload. RESTRICT stops everything but serving the customer. DELETE anonymises the account: identifiers destroyed, financial rows kept without an owner (item 12).',
  })
  async approve(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveDataSubjectRequestDto,
  ): Promise<{ request: DataSubjectRequestDto; export?: DataExport }> {
    // Forcing over open orders is a SUPER_ADMIN's call. Refused loudly rather than ignored:
    // a HEAD_OFFICE client sending force=true must learn it did not get what it asked for.
    if (dto?.force && user.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('Hanya Super Admin yang boleh memaksa penghapusan.');
    }
    const result = await this.requests.approve(id, user.sub, { force: dto?.force === true });
    return {
      request: DataSubjectRequestDto.from(result.request),
      ...(result.export ? { export: result.export } : {}),
    };
  }

  @ApiOkResponse({ type: DataSubjectRequestDto })
  @Can('pdpRequests')
  @Post(':id/reject')
  @ApiOperation({ summary: 'Refuse the request, with a reason the customer can read' })
  async reject(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectDataSubjectRequestDto,
  ): Promise<DataSubjectRequestDto> {
    return DataSubjectRequestDto.from(await this.requests.reject(id, user.sub, dto.reason));
  }
}
