import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';

import { AuthenticatedUser, CurrentUser, SelfScoped } from '@hydromart/platform';

import { CrmConfigService } from '../config/crm-config.service';
import { PushService } from '../application/services/push.service';
import { SubscribePushDto } from './dto/push.dto';
import { VapidPublicKey3ResponseDto } from './dto/responses.generated.dto';

/**
 * Web Push subscription management (design 7b transport). Any authenticated user — the
 * caller registers/removes their own browser's push endpoint; the VAPID public key is
 * needed client-side to create the subscription.
 */
@ApiTags('Push')
@ApiBearerAuth()
@Controller({ path: 'push', version: '1' })
export class PushController {
  constructor(
    private readonly push: PushService,
    private readonly config: CrmConfigService,
  ) {}

  /*
   * route-authz: takes no subject. It returns the same VAPID public key to every caller —
   * the one the browser needs to build a subscription, and which is public by construction
   * (it ships to every device that subscribes). There is nothing here to scope to a person
   * and no capability it belongs to, so neither @Can nor @CurrentUser applies.
   *
   * Left behind the global JwtAuthGuard rather than made @Public(): nothing needs it before
   * sign-in, and loosening auth to satisfy a checker is the wrong direction.
   *
   * PLAT-1: this was the checker's only accepted "reason alone" case, and it was ALSO the
   * proof that reason alone was never enough — RolesGuard had no decorator to read here and
   * refused it same as any other. @SelfScoped() is what makes the sentence above true at
   * runtime, not just in this comment.
   */
  @ApiOkResponse({ type: VapidPublicKey3ResponseDto })
  @SelfScoped()
  @Get('vapid-public-key')
  @ApiOperation({ summary: 'Public VAPID key the browser needs to subscribe (empty = push off)' })
  vapidPublicKey(): { key: string } {
    return { key: this.config.vapid.publicKey };
  }

  @ApiOkResponse({ description: 'No content.' })
  @SelfScoped()
  @Post('subscriptions')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Register this device for push notifications' })
  async subscribe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SubscribePushDto,
  ): Promise<void> {
    // An FCM registration carries no keypair. The columns are NOT NULL and stay that way
    // — no migration for this — so they hold empty strings for an Android row, which the
    // FCM adapter never reads.
    await this.push.subscribe(user.sub, {
      endpoint: dto.endpoint,
      p256dh: dto.keys?.p256dh ?? '',
      auth: dto.keys?.auth ?? '',
    });
  }

  /**
   * "Kirim percobaan": a push to the caller's OWN devices only, so a person can tell an app that
   * never registered from one that registered and was not shown. Answers how many devices there
   * were and on how many it arrived.
   */
  @ApiOkResponse({ description: '{ devices, delivered }' })
  @SelfScoped()
  @Post('test')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send a test notification to your own registered devices' })
  test(@CurrentUser() user: AuthenticatedUser): Promise<{ devices: number; delivered: number }> {
    return this.push.sendToCustomer(user.sub, {
      title: 'Hydromart',
      body: 'Notifikasi percobaan. Kalau ini muncul di perangkat Anda, notifikasi sudah aktif.',
      url: '/notifications',
    });
  }

  @ApiOkResponse({ description: 'No content.' })
  @SelfScoped()
  @Delete('subscriptions')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiQuery({ name: 'endpoint', required: true })
  @ApiOperation({ summary: 'Remove a device push subscription' })
  async unsubscribe(
    @CurrentUser() user: AuthenticatedUser,
    @Query('endpoint') endpoint: string,
  ): Promise<void> {
    if (!endpoint) throw new BadRequestException('endpoint is required');
    // `subscribe()` above scopes to `user.sub` and this did not: it deleted on the
    // endpoint alone, which made unregistering somebody else's device a matter of
    // knowing (or replaying) their endpoint string.
    await this.push.unsubscribe(user.sub, endpoint);
  }
}
