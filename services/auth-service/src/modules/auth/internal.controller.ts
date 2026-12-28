import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';

import { AccountService } from '../../application/services/account.service';
import { AuditService } from '../../application/services/audit.service';
import { TokenPurgeService } from '../../application/services/token-purge.service';
import { Public } from '../../common/decorators/public.decorator';
import { InternalAuthGuard, InternalCallers } from '@hydromart/platform';
import { BACKEND_SERVICES } from './internal-callers';
import { PublicCustomerDto } from './dto/responses.dto';
import {
  AssignStaffRoleDto,
  LookupCustomerIdsDto,
  StaffByRolesDto,
  PreRegisterCustomerDto,
  PreRegisterResultDto,
  CustomerByPhoneDto,
  CustomerByPhoneResultDto,
  ProvisionManagedStaffDto,
  ProvisionStaffDto,
  PurgeBeforeDto,
  SetStaffActiveDto,
  DepotStaffIdsDto,
  UpdateStaffProfileDto,
} from './dto/internal.dto';
import { PurgeAuditLogs3ResponseDto } from '../dto/responses.generated.dto';

/**
 * Service-to-service account provisioning for bulk imports. hr-service creates the
 * staff account behind an employee row; customer-service pre-registers an imported
 * customer. Both are done server-side ON PURPOSE: the HR role holds `hrAdmin` but not
 * `staffAdmin`, and `inviteStaff` takes an arbitrary role — routing the call through
 * here with a fixed role allowlist (`ProvisionStaffDto`) keeps a CSV row from ever
 * minting a HEAD_OFFICE/SUPER_ADMIN account.
 *
 * @Public() bypasses the JWT guard; InternalAuthGuard is then the sole, fail-closed auth. Every route
 * names its callers: these make accounts, change roles and read phone numbers, and the gateway, which
 * the internet talks to, holds a key for this service too. scripts/check-service-calls.mjs fails when
 * a service calls a route that does not name it.
 */
@ApiTags('Internal')
@Public()
@UseGuards(InternalAuthGuard)
@ApiSecurity('internal-key')
@Controller({ path: 'auth/internal', version: '1' })
export class InternalAccountController {
  constructor(
    private readonly account: AccountService,
    private readonly audit: AuditService,
    private readonly tokens: TokenPurgeService,
  ) {}

  /**
   * F8. Which accounts an operational alert about this depot should reach.
   *
   * Internal-key only, and ids only: crm needs somewhere to send a push, not a staff
   * directory. Handing it names and phone numbers would put the whole roster behind a
   * service key for a job that never needed one.
   */
  @ApiOkResponse({ type: DepotStaffIdsDto })
  @InternalCallers('crm', 'customer')
  @Get('staff/depot/:depotId')
  @ApiOperation({ summary: 'Active staff account ids at one depot (internal service auth)' })
  async staffIdsForDepot(
    @Param('depotId', new ParseUUIDPipe()) depotId: string,
  ): Promise<DepotStaffIdsDto> {
    return { ids: await this.account.staffIdsForDepot(depotId) };
  }

  /**
   * Flow 6b: the network-wide holders of a decision (finance, head office...), who belong to no
   * depot roster. Ids only, for the same reason as the depot route above.
   */
  @ApiOkResponse({ type: DepotStaffIdsDto })
  @InternalCallers('crm')
  @Post('staff/by-roles')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Active staff account ids holding any of these roles (internal service auth)' })
  async staffIdsByRoles(@Body() dto: StaffByRolesDto): Promise<DepotStaffIdsDto> {
    return { ids: await this.account.staffIdsByRoles(dto.roles) };
  }

  @ApiOkResponse({ type: PublicCustomerDto })
  @InternalCallers('hr')
  @Post('staff')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create or promote a staff account (internal service auth)' })
  async provisionStaff(@Body() dto: ProvisionStaffDto): Promise<PublicCustomerDto> {
    const staff = await this.account.inviteStaff(dto.phone, dto.role, dto.fullName, dto.depotId);
    return PublicCustomerDto.from(staff);
  }

  /**
   * The same provisioning, for the single-employee HR form rather than an import file.
   *
   * A separate route rather than a wider `ProvisionStaffDto`: widening that one would have
   * handed the spreadsheet path the supervision roles too, and a file of a thousand rows
   * is exactly the place those must not be reachable from.
   */
  @ApiOkResponse({ type: PublicCustomerDto })
  @InternalCallers('hr')
  @Post('staff/managed')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create or promote an HR-managed staff account (internal service auth)',
  })
  async provisionManagedStaff(@Body() dto: ProvisionManagedStaffDto): Promise<PublicCustomerDto> {
    const staff = await this.account.inviteStaff(
      dto.phone,
      dto.role,
      dto.fullName,
      dto.depotId,
      undefined,
      dto.grantedBy,
    );
    return PublicCustomerDto.from(staff);
  }

  /**
   * hr-service reporting that somebody resigned (or came back): the login follows.
   *
   * Writes only — see AccountService.setStaffActiveInternal. Answering with a push back to
   * hr-service would bounce the same change between the two services forever.
   */
  @ApiOkResponse({ type: PublicCustomerDto })
  @InternalCallers('hr')
  @Post('staff/status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Enable/disable a staff login (internal service auth)' })
  async setStaffActive(@Body() dto: SetStaffActiveDto): Promise<PublicCustomerDto> {
    const staff = await this.account.setStaffActiveInternal(dto.customerId, dto.active);
    return PublicCustomerDto.from(staff);
  }

  /**
   * CA-2-05: head office blocking a fraud flag, reaching the account behind it.
   *
   * The fraud queue's "Blokir" button only ever set the FLAG's own status, so an operator
   * pressed it, the row turned red, and the customer kept ordering. This is the door that
   * makes it mean something — `SUSPENDED` is refused at sign-in by
   * `Customer.ensureCanAuthenticate`.
   *
   * Separate from `staff/status` on purpose: that route refuses a CUSTOMER, this one
   * refuses staff. Suspending an employee has to go through HR so the employee record
   * agrees.
   */
  @ApiOkResponse({ type: PublicCustomerDto })
  @InternalCallers('admin')
  @Post('customers/status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Suspend or reinstate an end customer (internal service auth)' })
  async setCustomerActive(@Body() dto: SetStaffActiveDto): Promise<PublicCustomerDto> {
    const customer = await this.account.setCustomerActiveInternal(dto.customerId, dto.active);
    return PublicCustomerDto.from(customer);
  }

  /**
   * hr-service correcting an employee's name or phone: the login follows.
   *
   * Same write-only split as `staff/status` — HR is the notifying half. 409 when the new
   * number already belongs to another account; the edit is refused rather than merged.
   */
  @ApiOkResponse({ type: PublicCustomerDto })
  @InternalCallers('hr')
  @Post('staff/profile')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Update a staff login's name/phone (internal service auth)" })
  async updateStaffProfile(@Body() dto: UpdateStaffProfileDto): Promise<PublicCustomerDto> {
    const staff = await this.account.updateStaffProfileInternal(dto.customerId, {
      fullName: dto.fullName,
      phone: dto.phone,
      closeUnusedCustomer: dto.closeUnusedCustomer,
      actorId: dto.actorId,
      grantedBy: dto.grantedBy,
    });
    return PublicCustomerDto.from(staff);
  }

  // An HR jabatan change reaching the login. Same allowlist reasoning as `staff` above,
  // one rung wider (`HR_MANAGED_ROLES`) so a promotion up the supervision chain works
  // without leaving the person's old access in place.
  @ApiOkResponse({ type: PublicCustomerDto })
  @InternalCallers('hr')
  @Post('staff/role')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Change an existing staff account's role (internal service auth)" })
  async assignStaffRole(@Body() dto: AssignStaffRoleDto): Promise<PublicCustomerDto> {
    const staff = await this.account.setStaffRole(dto.customerId, dto.role, dto.depotId, dto.grantedBy);
    return PublicCustomerDto.from(staff);
  }

  @ApiOkResponse({ type: PreRegisterResultDto })
  @InternalCallers('customer')
  @Post('customers/pre-register')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Pre-register an imported customer as PENDING (internal service auth)' })
  preRegisterCustomer(@Body() dto: PreRegisterCustomerDto): Promise<PreRegisterResultDto> {
    return this.account.preRegisterCustomer(dto.phone, dto.fullName);
  }

  /** HD-18: read-only counterpart of `customers/pre-register`; never creates an account. */
  @ApiOkResponse({ type: CustomerByPhoneResultDto })
  @InternalCallers('customer', 'order')
  @Post('customers/by-phone')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'The customer id behind a phone number, or null (internal service auth)' })
  async customerByPhone(@Body() dto: CustomerByPhoneDto): Promise<CustomerByPhoneResultDto> {
    return this.account.customerByPhone(dto.phone);
  }

  /**
   * Name lookup for service-to-service callers. customer-service holds no name of its own
   * — its depot directory was reading the primary ADDRESS's recipientName, so a customer
   * with no primary address showed as "Tanpa nama". The account name lives here, so this
   * is where the directory asks for it.
   */
  @ApiOkResponse({ type: PublicCustomerDto, isArray: true })
  @InternalCallers(...BACKEND_SERVICES)
  @Post('customers/by-ids')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resolve customer ids to public profiles (internal service auth)' })
  async lookupByIds(@Body() dto: LookupCustomerIdsDto): Promise<PublicCustomerDto[]> {
    const customers = await this.account.lookupByIds(dto.ids);
    return customers.map(PublicCustomerDto.from);
  }

  /**
   * Retention enforcement: admin-service owns the policy, auth-service owns the rows.
   * The cutoff is passed in rather than recomputed here — one service decides what may
   * be deleted, and it is the one holding the compliance rule.
   */
  @ApiOkResponse({ type: PurgeAuditLogs3ResponseDto })
  @InternalCallers('admin')
  @Post('audit-logs/purge')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete audit rows older than the cutoff (internal service auth)' })
  purgeAuditLogs(@Body() dto: PurgeBeforeDto): Promise<{ deleted: number }> {
    return this.audit.purgeOlderThan(new Date(dto.cutoff));
  }

  /**
   * AUT-08: delete expired OTP challenges and refresh tokens. Same shape as the audit purge:
   * the caller supplies the cutoff; the service never deletes within a day of now.
   */
  @ApiOkResponse({ description: '{ otpTokens, refreshTokens }' })
  @InternalCallers()
  @Post('tokens/purge')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete expired OTP challenges and refresh tokens (internal service auth)' })
  purgeExpiredTokens(@Body() dto: PurgeBeforeDto): Promise<{ otpTokens: number; refreshTokens: number }> {
    return this.tokens.purgeExpired(new Date(dto.cutoff));
  }

  /**
   * AUT-08, scheduled: the scheduler (sweep.sh) sends no body, so it cannot supply the cutoff the
   * route above wants. This one chooses it: tokens that expired MORE THAN 30 DAYS AGO. Long
   * enough that nothing still useful (a late reuse check on a refresh family, an OTP dispute) is
   * gone; the service itself never deletes within a day of now either way. `ok` is the verdict
   * sweep.sh greps.
   */
  @ApiOkResponse({ description: '{ otpTokens, refreshTokens, ok }' })
  @InternalCallers('scheduler')
  @Post('tokens/sweep-expired')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Scheduled purge of tokens expired over 30 days ago (internal service auth)' })
  async sweepExpiredTokens(): Promise<{ otpTokens: number; refreshTokens: number; ok: boolean }> {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    return { ...(await this.tokens.purgeExpired(cutoff)), ok: true };
  }
}
