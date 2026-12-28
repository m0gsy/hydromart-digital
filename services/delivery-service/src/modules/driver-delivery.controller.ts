import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { AuthenticatedUser, CurrentUser, Role, Roles } from '@hydromart/platform';

import {
  DeliveryService,
  DriverDeliveryView,
  NoShowStatus,
} from '../application/services/delivery.service';
import { ContactMethod } from '../domain/no-show';
import { initiatorOf } from '../domain/sla';
import { DeliveryRecord } from '../application/ports/delivery.repository';
import { Page } from '../application/pagination';
import {
  ClaimOrderDto,
  FailDeliveryDto,
  InvalidOrderDto,
  ListDeliveriesQueryDto,
  ProofOfDeliveryDto,
  RecordContactAttemptDto,
  ReportLocationDto,
  RescheduleDeliveryDto,
} from './dto/delivery.dto';
import {
  DeliveryResponseDto,
  NoShowStatusResponseDto,
  PagedDeliveryResponseDto,
} from './dto/responses.generated.dto';

/** Driver-facing view: a driver only ever sees and acts on their own deliveries. */
@ApiTags('Driver Deliveries')
@ApiBearerAuth()
@Roles(Role.STAFF_DEPOT)
@Controller({ path: 'driver/deliveries', version: '1' })
export class DriverDeliveryController {
  constructor(private readonly deliveries: DeliveryService) {}

  @ApiOkResponse({ type: PagedDeliveryResponseDto })
  @Get()
  @ApiOperation({ summary: "List the current driver's deliveries" })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListDeliveriesQueryDto,
  ): Promise<Page<DeliveryRecord>> {
    return this.deliveries.listForDriver(user.sub, query);
  }

  /**
   * S1: take an order nobody has claimed.
   *
   * `orderId` in the BODY rather than the path — `check-depot-scope.mjs` enumerates by-id
   * ROUTES, and a `:orderId` segment here would add a sixty-sixth unguarded one to a
   * baseline of sixty-five for a route whose depot check lives in order-service, where the
   * row is. Declared before `:id` either way, so it is not swallowed by that param route.
   */
  @ApiOkResponse({ type: DeliveryResponseDto })
  @Post('claim')
  @ApiOperation({ summary: 'Claim an unassigned order for yourself (S1)' })
  claim(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ClaimOrderDto,
    @Headers('authorization') authorization: string,
  ): Promise<DeliveryRecord> {
    return this.deliveries.claimByDriver(user.sub, dto.orderId, authorization);
  }

  @ApiOkResponse({ type: DeliveryResponseDto })
  @Get(':id')
  @ApiOperation({ summary: "Get one of the driver's deliveries" })
  get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<DriverDeliveryView> {
    return this.deliveries.getForDriver(user.sub, id);
  }

  @ApiOkResponse({ type: DeliveryResponseDto })
  @Patch(':id/pickup')
  @ApiOperation({ summary: 'Mark the order picked up (advances the order to PICKED_UP)' })
  pickup(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('authorization') authorization: string,
  ): Promise<DeliveryRecord> {
    return this.deliveries.pickup(user.sub, id, authorization);
  }

  @ApiOkResponse({ type: DeliveryResponseDto })
  @Patch(':id/start')
  @ApiOperation({ summary: 'Start delivery (advances the order to ON_DELIVERY)' })
  start(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('authorization') authorization: string,
  ): Promise<DeliveryRecord> {
    return this.deliveries.start(user.sub, id, authorization);
  }

  @ApiOkResponse({ type: DeliveryResponseDto })
  @Post(':id/complete')
  @ApiOperation({ summary: 'Complete delivery with proof (advances the order to DELIVERED)' })
  complete(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ProofOfDeliveryDto,
    @Headers('authorization') authorization: string,
  ): Promise<DeliveryRecord> {
    return this.deliveries.complete(
      user.sub,
      id,
      {
        photoUrl: dto.photoUrl,
        signatureUrl: dto.signatureUrl ?? null,
        // `?? null` and never `?? true`: an old APK omits the field entirely, and that is
        // "nobody asked", not "the courier said yes".
        sealIntact: dto.sealIntact ?? null,
        recipientName: dto.recipientName,
        latitude: dto.latitude,
        longitude: dto.longitude,
        note: dto.note ?? null,
        capturedAt: dto.capturedAt ? new Date(dto.capturedAt) : null,
      },
      authorization,
      dto.integrityToken
        ? {
            token: dto.integrityToken,
            // The order the app binds them in: `run` in apps/web/src/lib/offline-queue.ts.
            boundTo: [user.sub, id, dto.capturedAt ?? '', dto.latitude, dto.longitude, dto.photoUrl],
          }
        : null,
    );
  }

  @ApiOkResponse({ type: DeliveryResponseDto })
  @Post(':id/location')
  @ApiOperation({ summary: 'Report current GPS position (live tracking, while en route)' })
  reportLocation(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReportLocationDto,
  ): Promise<DeliveryRecord> {
    return this.deliveries.reportLocation(user.sub, id, dto.lat, dto.lng);
  }

  @ApiOkResponse({ type: DeliveryResponseDto })
  @Patch(':id/fail')
  @ApiOperation({ summary: 'Mark the delivery failed' })
  fail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FailDeliveryDto,
    @Headers('authorization') authorization?: string,
  ): Promise<DeliveryRecord> {
    // Forwarded so the failure can cancel the order (and release its stock hold).
    return this.deliveries.fail(user.sub, id, dto.reason, authorization, dto.cashReturned, dto.reasonCode, dto.note);
  }

  /**
   * CA-4-30 — the same gate, readable. The POST below was the ONLY way to learn the state
   * of a no-show, so a courier whose app restarted mid-wait could see it again only by
   * adding an attempt they had not made.
   */
  @ApiOkResponse({ type: NoShowStatusResponseDto })
  @Get(':id/contact-attempts')
  @ApiOperation({ summary: 'Read the no-show gate status without recording an attempt (5a)' })
  contactStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<NoShowStatus> {
    return this.deliveries.contactStatus(user.sub, id);
  }

  @ApiOkResponse({ type: NoShowStatusResponseDto })
  @Post(':id/contact-attempts')
  @ApiOperation({ summary: 'Record a contact attempt; returns the no-show gate status (5a)' })
  recordContactAttempt(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordContactAttemptDto,
  ): Promise<NoShowStatus> {
    return this.deliveries.recordContactAttempt(
      user.sub,
      id,
      dto.method ?? ContactMethod.CALL,
      dto.note,
    );
  }

  @ApiOkResponse({ type: DeliveryResponseDto })
  @Patch(':id/no-show')
  @ApiOperation({ summary: 'Fail the delivery as a no-show (gated on attempts + wait, 5a)' })
  markNoShow(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('authorization') authorization?: string,
  ): Promise<DeliveryRecord> {
    return this.deliveries.markNoShow(user.sub, id, new Date(), authorization);
  }

  @ApiOkResponse({ type: DeliveryResponseDto })
  @Patch(':id/invalid-order')
  @ApiOperation({ summary: 'Courier: the order is invalid, hand it back to the depot (reschedule variant)' })
  invalidOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InvalidOrderDto,
    @Headers('authorization') authorization: string,
  ): Promise<DeliveryRecord> {
    return this.deliveries.markInvalidOrder(user.sub, id, {
      reason: dto.reason,
      cashReturned: dto.cashReturned,
      authorization,
    });
  }

  @ApiOkResponse({ type: DeliveryResponseDto })
  @Patch(':id/reschedule')
  @ApiOperation({ summary: 'Reschedule the delivery to a later slot (3c)' })
  reschedule(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RescheduleDeliveryDto,
    // Forwarded so the order can be handed back to the dispatch queue (PREPARING).
    @Headers('authorization') authorization: string,
  ): Promise<DeliveryRecord> {
    return this.deliveries.reschedule(user.sub, id, {
      rescheduledFor: new Date(dto.rescheduledFor),
      slot: dto.slot,
      note: dto.note,
      cashReturned: dto.cashReturned,
      authorization,
      initiator: initiatorOf(dto.reason),
    });
  }
}
