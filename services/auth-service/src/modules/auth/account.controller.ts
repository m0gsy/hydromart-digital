import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';

import { AccountService } from '../../application/services/account.service';
import { PhoneChangeService } from '../../application/services/phone-change.service';
import { DataSubjectService } from '../../application/services/data-subject.service';
import { TokenService } from '../../application/services/token.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import {
  AuditMutationsInterceptor,
  AuditSelfRecorded,
  Can,
  ImportSummary,
  OwnerCan,
  SelfScoped,
} from '@hydromart/platform';

import { getRequestContext } from '../../common/http/request-context';
import { AuthenticatedUser } from '../../common/interfaces/authenticated-user';
import { CounterLookupResponseDto, CustomerLookupDto } from './dto/customer-lookup.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { UpdateAccountDto } from './dto/update-account.dto';
import {
  ConfirmPhoneChangeDto,
  CorrectCustomerPhoneDto,
  PhoneChangeChallengeDto,
  RequestPhoneChangeDto,
} from './dto/change-phone.dto';
import {
  ChangeStaffRoleDto,
  ImportStaffDto,
  InviteStaffDto,
  ListDriversQueryDto,
  ListStaffQueryDto,
  SetStaffActiveConsoleDto,
  SetStaffDepotDto,
} from './dto/staff.dto';
import {
  MessageResponseDto,
  PublicCustomerDto,
  SessionInfoDto,
} from './dto/responses.dto';
import {
  CountCustomers3ResponseDto,
  DeleteStaffResponseDto,
  ImportResponseDto,
  ListStaff3ResponseDto,
} from '../dto/responses.generated.dto';

/**
 * How many cashier phone lookups one client may make a minute. A cashier asks once per buyer,
 * after they stop typing, so this is far above honest use; it exists to make walking through
 * numbers to see which ones are customers slow instead of free.
 */
export const COUNTER_LOOKUP_LIMIT_PER_MINUTE = 30;

@ApiTags('Account')
@ApiBearerAuth()
@Controller({ version: '1' })
export class AccountController {
  constructor(
    private readonly account: AccountService,
    private readonly tokens: TokenService,
    // Deleting a staff account runs the same anonymisation the PDP queue does; the trigger
    // differs, the machinery must not.
    private readonly dataSubject: DataSubjectService,
    private readonly phoneChange: PhoneChangeService,
  ) {}

  @SelfScoped()
  @Get('auth/me')
  @ApiOperation({ summary: 'Get the currently authenticated account' })
  @ApiOkResponse({ type: PublicCustomerDto })
  async me(@CurrentUser() user: AuthenticatedUser): Promise<PublicCustomerDto> {
    const profile = await this.account.getProfile(user.sub);
    return PublicCustomerDto.withCapabilities(profile);
  }

  @SelfScoped()
  @Patch('auth/me')
  @ApiOperation({ summary: 'Update the authenticated account (name, email)' })
  @ApiOkResponse({ type: PublicCustomerDto })
  async updateProfile(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateAccountDto,
  ): Promise<PublicCustomerDto> {
    const profile = await this.account.updateProfile(user.sub, {
      fullName: dto.fullName,
      email: dto.email,
    });
    return PublicCustomerDto.from(profile);
  }

  /**
   * K1.4, step one. Sends a code to the number the caller wants to move to and one to the
   * number the account has now (F-002). Nothing about
   * the account changes here — an unconfirmed request leaves only an audit row, which is
   * what a failed hijack attempt should leave.
   */
  @SelfScoped()
  @Post('auth/me/phone')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send a code to the new phone number and one to the present number (K1.4, F-002)' })
  @ApiOkResponse({ type: PhoneChangeChallengeDto })
  @AuditSelfRecorded('writes auth.phone.change_requested itself, the number masked')
  async requestPhoneChange(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: RequestPhoneChangeDto,
    @Req() req: Request,
  ): Promise<PhoneChangeChallengeDto> {
    const challenge = await this.phoneChange.request(user.sub, dto.phone, getRequestContext(req));
    return PhoneChangeChallengeDto.fromChange(challenge);
  }

  /**
   * K1.4, step two. Spends both codes and moves the account onto the number the new one was
   * delivered to — read off the stored challenge, never off this request. Every session is
   * revoked on success, including this one, so the caller signs in again on the new number.
   */
  @SelfScoped()
  @Post('auth/me/phone/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm both codes and move the account to the new number (K1.4, F-002)' })
  @ApiOkResponse({ type: PublicCustomerDto })
  @AuditSelfRecorded('writes auth.phone.changed itself, the number masked')
  async confirmPhoneChange(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ConfirmPhoneChangeDto,
    @Req() req: Request,
  ): Promise<PublicCustomerDto> {
    const profile = await this.phoneChange.confirm(user.sub, dto, getRequestContext(req));
    return PublicCustomerDto.from(profile);
  }

  // Staff-only: resolve a phone to a customer id for voucher grant. Mirrors the
  // promo-service voucher-write roles (marketing / depot-manager / super-admin).
  //
  // HR is here for a different reason: adding an employee promotes the account behind that
  // phone if one exists, so one mistyped digit turns a customer into a KEPALA_DEPOT. HR has
  // to be able to see whose number they typed BEFORE they save it.
  //
  // C-5: HEAD_OFFICE and DIREKTUR for the same reason, because `hrAdmin` is
  // ['HR','HEAD_OFFICE','DIREKTUR','SUPER_ADMIN'] — those two can open the employee form and
  // were the only ones the confirmation never reached. The form catches the 403 into "no
  // dialog", so they promoted a mistyped customer in silence: precisely the failure the
  // confirmation exists to prevent, for half the people who can trigger it.
  @Can('customerPhoneLookup')
  @Get('auth/customers/lookup')
  @ApiOperation({ summary: 'Staff: look up a customer by exact phone (for voucher grant)' })
  @ApiOkResponse({ type: PublicCustomerDto })
  async lookupByPhone(@Query() query: CustomerLookupDto): Promise<PublicCustomerDto> {
    const customer = await this.account.lookupByPhone(query.phone);
    return PublicCustomerDto.from(customer);
  }

  // The cashier's read-only "is this number already a customer?" Same capability as the walk-in
  // sale itself, because it exists for that screen alone; `customerPhoneLookup` would hand the
  // whole customer record to a role that has no use for it. Declared before any `:id` route.
  @Can('walkInSale')
  @Throttle({ default: { limit: COUNTER_LOOKUP_LIMIT_PER_MINUTE, ttl: 60_000 } })
  @Get('auth/customers/counter-lookup')
  @ApiOperation({ summary: 'Cashier: is this phone already a customer? (registered + first name only)' })
  @ApiOkResponse({ type: CounterLookupResponseDto })
  counterLookup(@Query() query: CustomerLookupDto): Promise<CounterLookupResponseDto> {
    return this.account.counterLookup(query.phone);
  }

  // Staff-only: resolve a batch of customer ids to names (reseller console row labels).
  // Same staff scope as the reseller registry it feeds (HQ + depot-manager).
  @Can('customerNameLookup')
  @Get('auth/customers/by-ids')
  @ApiOperation({ summary: 'Staff: resolve customer ids to public profiles (comma-separated)' })
  @ApiOkResponse({ type: PublicCustomerDto, isArray: true })
  async lookupByIds(@Query('ids') ids?: string): Promise<PublicCustomerDto[]> {
    const list = (ids ?? '').split(',').map((s) => s.trim());
    const customers = await this.account.lookupByIds(list);
    return customers.map(PublicCustomerDto.from);
  }

  /**
   * F-002: a customer whose old number is dead cannot prove it, so a super admin moves the number after
   * checking who they are. `accessMatrixWrite` as at `auth/staff/:id/role`, and like there the service
   * refuses anybody who is not an active SUPER_ADMIN, whatever the matrix says.
   */
  @Can('accessMatrixWrite')
  @Patch('auth/customers/:id/phone')
  @ApiOperation({ summary: 'Move a customer to another phone number (F-002)' })
  @ApiOkResponse({ type: PublicCustomerDto })
  @AuditSelfRecorded('writes auth.phone.changed itself, the numbers masked, naming who did it')
  async correctCustomerPhone(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CorrectCustomerPhoneDto,
  ): Promise<PublicCustomerDto> {
    return PublicCustomerDto.from(await this.account.correctCustomerPhone(id, dto, user.sub));
  }

  // Staff & roles directory (PRD Module 7). Managing who has which role is a
  // head-office / super-admin responsibility; mirrored client-side in roles.ts.
  // `staffDirectoryFinance`, not `staffDirectory`: FINANCE reads this ONLY to put a name on a
  // franchise owner it is releasing money to. The role filter below holds it to that — it
  // must not turn into a staff roster for the people who run the books.
  @ApiOkResponse({ type: ListStaff3ResponseDto })
  @Can('staffDirectoryFinance')
  @Get('auth/staff')
  @ApiOperation({ summary: 'List staff accounts (paginated, optional role filter)' })
  async listStaff(
    @Query() query: ListStaffQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{
    items: PublicCustomerDto[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (user.role === 'FINANCE' && query.role !== 'FRANCHISE_OWNER') {
      throw new ForbiddenException('Keuangan hanya dapat melihat daftar pemilik waralaba.');
    }
    const depotId = await this.scopedDepotFilter(user, query.depotId);
    const result = await this.account.listStaff(
      query.page ?? 1,
      query.limit ?? 20,
      query.role,
      depotId,
      query.search,
    );
    return { ...result, items: result.items.map(PublicCustomerDto.from) };
  }

  /**
   * The depot a staff-facing list must be narrowed to, decided from the CALLER.
   *
   * - depot-locked roles (kepala depot, depot staff) and depot managers: their own depot.
   *   Read from the ACCOUNT, not the token: a depot assigned after sign-in is not in the
   *   claim yet, and an account with no depot must deny rather than widen to the network.
   * - everyone else (HQ, direktur, super admin): whatever they asked for, or all.
   */
  private scopedDepotFilter(
    user: AuthenticatedUser,
    requested?: string,
  ): Promise<string | undefined> {
    // The rule itself lives on AccountService now. It was a private method here, which is how
    // `GET /auth/audit/depot` came to ship without it — a second controller needed the same
    // narrowing and had no way to reach this one. One copy, two callers.
    return this.account.resolveScopedDepot(user, requested);
  }

  // Driver roster for dispatch (feature 9b): pick a courier by name. Unlike the
  // staff directory above (head-office / super-admin only), dispatchers must be
  // able to read this, so it also allows the depot dispatch roles.
  @Can('driverRosterRead')
  @Get('auth/drivers')
  @ApiOperation({ summary: 'List active drivers (couriers) for dispatch, scoped to the caller' })
  @ApiOkResponse({ type: PublicCustomerDto, isArray: true })
  async listDrivers(
    @Query() query: ListDriversQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PublicCustomerDto[]> {
    const drivers = await this.account.listDrivers(
      await this.scopedDepotFilter(user, query.depotId),
    );
    return drivers.map(PublicCustomerDto.from);
  }

  // HQ overview KPI (feature: new-customers tile): count of end-customer signups
  // in an optional [from, to) ISO window. Head-office / super-admin only.
  @ApiOkResponse({ type: CountCustomers3ResponseDto })
  @Can('staffAdmin')
  @Get('auth/customers/count')
  @ApiOperation({ summary: 'HQ: count new customer signups in an optional date window' })
  async countCustomers(
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<{ count: number; from: string | null; to: string | null }> {
    const fromDate = from ? new Date(from) : undefined;
    const toDate = to ? new Date(to) : undefined;
    const count = await this.account.countNewCustomers(
      fromDate && !Number.isNaN(fromDate.getTime()) ? fromDate : undefined,
      toDate && !Number.isNaN(toDate.getTime()) ? toDate : undefined,
    );
    return { count, from: from ?? null, to: to ?? null };
  }

  @Can('staffAdmin')
  /*
   * CA-2-67: staff routes only, not the class.
   *
   * This controller also carries `auth/me`, the phone-change pair and logout, and those
   * already write their own entries (`auth.phone.changed`, `auth.logout`) with the masking
   * a phone number needs. Intercepting the class would have logged each of them twice and
   * put customers' profile edits into a trail meant for privileged decisions.
   */
  @UseInterceptors(AuditMutationsInterceptor)
  @Post('auth/staff/invite')
  @ApiOperation({ summary: 'Invite (create) or promote an account to a staff role' })
  @ApiOkResponse({ type: PublicCustomerDto })
  async inviteStaff(
    @Body() dto: InviteStaffDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PublicCustomerDto> {
    // The console path: account AND employee record. See inviteStaffWithEmployee for why
    // the internal (hr-service) route deliberately does not come through here.
    // The caller's own role goes with it: `staffAdmin` says who may invite, not what they
    // may grant (AUTHZ-1).
    const staff = await this.account.inviteStaffWithEmployee(dto, user.role as never);
    return PublicCustomerDto.from(staff);
  }

  /**
   * Move a staff account to another depot. Separate from the invite: re-inviting the same
   * phone was the only way to do this, and it carried a role and a reactivation with it.
   */
  @Can('staffAdmin')
  @OwnerCan('ownerStaff')
  @UseInterceptors(AuditMutationsInterceptor)
  @Patch('auth/staff/:id/depot')
  @ApiOperation({ summary: 'Move a staff account to another depot' })
  @ApiOkResponse({ type: PublicCustomerDto })
  async setStaffDepot(
    @Param('id') id: string,
    @Body() dto: SetStaffDepotDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PublicCustomerDto> {
    await this.account.assertOwnerMayRun(user, id, { toDepot: dto.depotId ?? null });
    const staff = await this.account.setStaffDepot(id, dto.depotId ?? null);
    return PublicCustomerDto.from(staff);
  }

  /**
   * Change the role of a login that is not an employee, without the employee record an invite
   * would open. `accessMatrixWrite`, not `staffAdmin`: this can also take a role away. The service
   * refuses anybody who is not an active SUPER_ADMIN, whatever the matrix says.
   */
  @Can('accessMatrixWrite')
  @UseInterceptors(AuditMutationsInterceptor)
  @Patch('auth/staff/:id/role')
  @ApiOperation({ summary: 'Change the role of a staff login that has no employee record' })
  @ApiOkResponse({ type: PublicCustomerDto })
  async changeStaffRole(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeStaffRoleDto,
  ): Promise<PublicCustomerDto> {
    return PublicCustomerDto.from(await this.account.changeStaffRole(id, dto.role, user.sub));
  }

  /**
   * Switch a staff login off or back on from the console — and carry it to their employee
   * record. The console had no way to do this at all, which is what made the other
   * direction (hr-service reporting a resignation) the only one that ever fired.
   */
  @Can('staffAdmin')
  @OwnerCan('ownerStaff')
  @UseInterceptors(AuditMutationsInterceptor)
  @Patch('auth/staff/:id/status')
  @ApiOperation({ summary: 'Enable or disable a staff login (and their employee record)' })
  @ApiOkResponse({ type: PublicCustomerDto })
  async setStaffActive(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: SetStaffActiveConsoleDto,
  ): Promise<PublicCustomerDto> {
    await this.account.assertOwnerMayRun(user, id);
    const staff = await this.account.setStaffActive(id, dto.active, user.sub);
    return PublicCustomerDto.from(staff);
  }

  /**
   * Delete a staff account: anonymise the identity everywhere and close the login for good.
   *
   * `staffDelete` (SUPER_ADMIN), not `staffAdmin`: head office may invite, and a mistaken
   * invite is one click from being fixed. This one is not undoable. A franchise owner deletes the
   * logins of their own depot, and never one with a customer's history (`assertOwnerMayRun`).
   */
  @ApiOkResponse({ type: DeleteStaffResponseDto })
  @Can('staffDelete')
  @OwnerCan('ownerStaff')
  @UseInterceptors(AuditMutationsInterceptor)
  @Delete('auth/staff/:id')
  @ApiOperation({ summary: 'Delete (anonymise) a staff account — irreversible' })
  async deleteStaff(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ deleted: true; employeeAnonymised: boolean }> {
    await this.account.assertOwnerMayRun(user, id, { forGood: true });
    return this.dataSubject.deleteStaffAccount(id, user.sub);
  }

  @ApiOkResponse({ type: ImportResponseDto })
  @Can('staffAdmin')
  @UseInterceptors(AuditMutationsInterceptor)
  @Post('auth/staff/import')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Bulk-invite staff accounts from the HQ spreadsheet wizard',
    description:
      'One row per account, validated exactly like the single invite. A row that fails stops only itself; a phone that already has an account is promoted and reported as updated.',
  })
  async importStaff(
    @Body() dto: ImportStaffDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ImportSummary> {
    return this.account.importStaff(dto.rows, user.role as never);
  }

  @SelfScoped()
  @Get('sessions')
  @ApiOperation({ summary: 'List active device sessions' })
  @ApiOkResponse({ type: SessionInfoDto, isArray: true })
  async sessions(@CurrentUser() user: AuthenticatedUser): Promise<SessionInfoDto[]> {
    const sessions = await this.account.listSessions(user.sub);
    return sessions.map((session) => SessionInfoDto.from(session));
  }

  @SelfScoped()
  @Post('sessions/:id/revoke')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke one of your own active device sessions by id' })
  @ApiOkResponse({ type: MessageResponseDto })
  @AuditSelfRecorded('a customer ending their own session')
  async revokeSession(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MessageResponseDto> {
    const ok = await this.account.revokeSession(user.sub, id);
    if (!ok) throw new NotFoundException('Session not found.');
    return { message: 'Session revoked.' };
  }

  @SelfScoped()
  @Post('auth/logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign out of the current session (revoke a refresh token)' })
  @ApiOkResponse({ type: MessageResponseDto })
  @AuditSelfRecorded('writes auth.logout itself')
  async logout(
    @Body() dto: RefreshTokenDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<MessageResponseDto> {
    await this.tokens.logout({
      refreshToken: dto.refreshToken,
      actorCustomerId: user.sub,
      context: getRequestContext(req),
    });
    return { message: 'Signed out.' };
  }

  @SelfScoped()
  @Post('auth/logout/all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign out of every device (revoke all sessions)' })
  @ApiOkResponse({ type: MessageResponseDto })
  @AuditSelfRecorded('writes auth.logout_all itself')
  async logoutAll(
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<MessageResponseDto> {
    await this.account.logoutAll(user.sub, getRequestContext(req));
    return { message: 'Signed out of all devices.' };
  }
}
