import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';

import { can } from '@hydromart/access';
import {
  AuthenticatedUser,
  Can,
  CurrentUser,
  InternalAuthGuard,
  Public,
  Role,
  Roles,
  depotScopeIds,
} from '@hydromart/platform';

import { NotificationService } from '../application/services/notification.service';
import { OPS_EVENTS } from '../domain/notification-event';
import {
  NotificationDto,
  OpsFeedQueryDto,
  OpsNotificationDto,
  OpsReadAllResultDto,
  OpsReadResultDto,
  PdpAnonymiseDto,
  PurgeNotificationsDto,
  SendNotificationDto,
} from './dto/notification.dto';
import { PdpErasedResponseDto, Purge3ResponseDto } from './dto/responses.generated.dto';

// Fired by upstream services (order-service) forwarding the acting fulfilment staff
// member's token; SUPER_ADMIN can trigger manually. Not a customer-facing endpoint.
// NOTE (MVP ceiling, same as sibling coordination endpoints): trusts the forwarded
// staff token — proper hardening is service-to-service auth.
@ApiTags('Notifications')
@ApiBearerAuth()
@Controller({ path: 'notifications', version: '1' })
export class NotificationController {
  constructor(private readonly notifications: NotificationService) {}

  // Customer-facing inbox: the caller's own notification feed, newest first.
  @Roles(Role.CUSTOMER)
  @Get('me')
  @ApiOperation({ summary: "List the current customer's notifications" })
  @ApiOkResponse({ type: NotificationDto, isArray: true })
  async listMine(@CurrentUser() user: AuthenticatedUser): Promise<NotificationDto[]> {
    const records = await this.notifications.listForCustomer(user.sub);
    return records.map((record) => NotificationDto.from(record));
  }

  // Staff operational feed (PRD 10d): recent operational alerts (low stock, …), each
  // carrying the caller's own read receipt — reads are per staff member, not shared.
  //
  // `ownNotifPrefs`, every staff role, and not `opsNotif`: an assistant supervisor, finance, a
  // franchise owner and marketing all receive notifications (a leave to sign, a refund to decide, an
  // announcement) and had no list to read them in. What each one sees is cut by the service: what is
  // addressed to them, the decisions their capability covers, and the depot alerts only with opsNotif.
  @Can('ownNotifPrefs')
  @Get('ops')
  @ApiOperation({ summary: 'List recent operational notifications (staff ops center)' })
  @ApiOkResponse({ type: OpsNotificationDto, isArray: true })
  async listOps(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: OpsFeedQueryDto,
  ): Promise<OpsNotificationDto[]> {
    // O6: a depot's staff see their own depot's alerts (plus the ones belonging to no
    // depot). Head office and the director have no depot of their own — `depotScopeIds`
    // answers `undefined` for them, which is "every depot", exactly as before this filter.
    // The reader's role: a decision's row is shown to those who may make it (flow 6b).
    const scope = readerScope(user);
    const records = await this.notifications.listOpsFeed(user.sub, scope.depotIds, query.limit, user.role, {
      events: parseEvents(query.events),
      after: query.cursor,
      unreadOnly: query.unread,
      personalOnly: scope.personalOnly,
    });
    const headOffice = can('hqBackOffice', user.role);
    return records.map((record) => OpsNotificationDto.fromOps(record, user.sub, headOffice));
  }

  // One row of the same feed: the detail a tap opens when the row has no screen of its own for this reader.
  @Can('ownNotifPrefs')
  @Get('ops/:id')
  @ApiOperation({ summary: 'One operational notification, as the caller would see it in their feed' })
  @ApiOkResponse({ type: OpsNotificationDto })
  async getOps(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<OpsNotificationDto> {
    const scope = readerScope(user);
    const record = await this.notifications.getOps(id, user.sub, scope.depotIds, user.role, scope.personalOnly);
    if (!record) throw new NotFoundException('Operational notification not found');
    return OpsNotificationDto.fromOps(record, user.sub, can('hqBackOffice', user.role));
  }

  // The customer inbox's own detail: a row with no screen of its own opens here.
  @Roles(Role.CUSTOMER)
  @Get('me/:id')
  @ApiOperation({ summary: "One of the current customer's notifications" })
  @ApiOkResponse({ type: NotificationDto })
  async getMine(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<NotificationDto> {
    const record = await this.notifications.getMine(id, user.sub);
    if (!record) throw new NotFoundException('Notification not found');
    return NotificationDto.from(record);
  }

  @Can('ownNotifPrefs')
  @Post('ops/:id/read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark one operational notification read (idempotent)' })
  @ApiOkResponse({ type: OpsReadResultDto })
  async markOpsRead(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<OpsReadResultDto> {
    const scope = readerScope(user);
    const readAt = await this.notifications.markOpsRead(id, user.sub, scope.depotIds, user.role, scope.personalOnly);
    if (!readAt) throw new NotFoundException('Operational notification not found');
    return { readAt };
  }

  @Can('ownNotifPrefs')
  @Post('ops/read-all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark the whole operational feed read (idempotent)' })
  @ApiOkResponse({ type: OpsReadAllResultDto })
  async markAllOpsRead(@CurrentUser() user: AuthenticatedUser): Promise<OpsReadAllResultDto> {
    const scope = readerScope(user);
    return {
      marked: await this.notifications.markAllOpsRead(user.sub, scope.depotIds, undefined, user.role, scope.personalOnly),
    };
  }

  /*
   * CRM-1: this took `orderFulfilment` — every depot's floor staff — and any event, BROADCAST
   * included, to any phone or customer id. So a counter account could write free text into
   * any customer's inbox and push it, with no depot and no marketing check. Nothing calls it
   * with a user token: every service sends through `internal` below. What is left is the
   * manual trigger the header comment always described, and only for a super admin.
   */
  @ApiOkResponse({ type: NotificationDto })
  @Roles(Role.SUPER_ADMIN)
  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send an event-triggered WhatsApp notification (FR-093/FR-094)' })
  async send(@Body() dto: SendNotificationDto): Promise<NotificationDto | null> {
    return this.dispatch(dto);
  }

  // Service-to-service path for system-triggered events with no end-user token
  // (e.g. auth-service registration welcome, payment webhooks). Authenticated by the
  // shared INTERNAL_SERVICE_KEY, not a JWT. @Public() bypasses the global JWT guard;
  // InternalAuthGuard is then the sole (fail-closed) auth.
  @ApiOkResponse({ type: NotificationDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send a system-triggered notification (internal service auth)' })
  async sendInternal(@Body() dto: SendNotificationDto): Promise<NotificationDto | null> {
    return this.dispatch(dto);
  }

  // Retention sweep driven by admin-service (M23-21 enforcement). Same internal-key
  // auth as the send path — never reachable with an end-user token.
  @ApiOkResponse({ type: Purge3ResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/purge')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete notification history older than the cutoff (internal)' })
  purge(@Body() dto: PurgeNotificationsDto): Promise<{ deleted: number }> {
    return this.notifications.purgeOlderThan(new Date(dto.cutoff));
  }

  /*
   * UU PDP item 13 — forget one person, on request rather than on a window.
   *
   * Erasure used to be one call to customer-service, so `docs/AUDIT_L3.md` §4.2 found
   * 3.033 notification rows and 17 campaign recipients still carrying the phone number of
   * people who had asked to be forgotten. auth-service's erasure registry calls this, and
   * reports it UNENFORCED if it cannot — the gap is named either way.
   */
  @ApiOkResponse({ type: PdpErasedResponseDto })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Post('internal/pdp-anonymise')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Erase one person from notification + campaign history (internal)' })
  pdpAnonymise(@Body() dto: PdpAnonymiseDto): Promise<{ erased: number }> {
    return this.notifications.erasePerson(dto.customerId, dto.phone ?? null);
  }

  /** Empty when nothing was filed: a promotion for a customer who limits processing (F-019). */
  private async dispatch(dto: SendNotificationDto): Promise<NotificationDto | null> {
    const record = await this.notifications.notify(
      dto.event,
      dto.phone,
      dto.vars ?? {},
      dto.customerId ?? null,
      dto.depotId ?? null,
      dto.dedupeKey ?? null,
    );
    return record && NotificationDto.from(record);
  }
}

/**
 * The depots a staff reader's feed is cut to. An account whose role is tied to a depot but has none
 * assigned (`depotScopeIds` refuses it) is not turned away any more: it still has what is addressed to
 * it, so it reads that and nothing else.
 */
function readerScope(user: AuthenticatedUser): { depotIds?: readonly string[]; personalOnly: boolean } {
  try {
    return { depotIds: depotScopeIds(user), personalOnly: false };
  } catch {
    return { depotIds: [], personalOnly: true };
  }
}

/** `events=A,B`: the names this service files into the staff feed; anything else is ignored, not trusted. */
function parseEvents(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const known = new Set<string>(OPS_EVENTS);
  const asked = raw.split(',').map((e) => e.trim()).filter((e) => known.has(e));
  // Every name unknown means a filter that matches nothing, not "no filter": an empty feed, not the whole one.
  return asked.length > 0 ? asked : [];
}
