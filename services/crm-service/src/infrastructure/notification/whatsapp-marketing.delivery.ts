import { Inject, Injectable } from '@nestjs/common';

import { BroadcastContext, BroadcastDeliveryPort } from '../../application/ports/broadcast-delivery.port';
import { WaConsentRepository, WaMessageRepository } from '../../application/ports/wa.repository';
import { NotificationPreferencePort } from '../../application/ports/notification-preference.port';
import { WA_PEER_AIWEB } from '../../application/services/whatsapp-consent.service';
import { WhatsappService } from '../../application/services/whatsapp.service';
import { CRM_TOKENS } from '../../application/tokens';
import { CrmConfigService } from '../../config/crm-config.service';
import { WaMarketingHoldError, WaMarketingSkippedError } from '../../domain/errors';
import { inWaMarketingHours, marketingEligibility } from '../../domain/wa-marketing';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * HD-24: how a WhatsApp campaign reaches one recipient. Consent, frequency, the customer-service promo flag and the
 * AI web's STOP list are read again HERE, at send time: the audience was only right when the campaign was made.
 * Outcomes the sweep records: returns = SENT (accepted into the queue; Meta's final word is in `wa_messages`),
 * `WaMarketingSkippedError` = SKIPPED with the reason, `WaMarketingHoldError` = PENDING for a day then SKIPPED,
 * anything else = FAILED.
 */
@Injectable()
export class WhatsappMarketingDelivery implements BroadcastDeliveryPort {
  constructor(
    private readonly config: CrmConfigService,
    @Inject(CRM_TOKENS.WaConsentRepository) private readonly consent: WaConsentRepository,
    @Inject(CRM_TOKENS.WaMessageRepository) private readonly messages: WaMessageRepository,
    @Inject(CRM_TOKENS.NotificationPreference) private readonly prefs: NotificationPreferencePort,
    private readonly whatsapp: WhatsappService,
  ) {}

  async deliver(phone: string, _message: string, customerId: string, context?: BroadcastContext): Promise<void> {
    if (!context) throw new Error('WhatsApp campaign context missing');
    const now = new Date();
    // A batch claimed at 19:59 must not go out after 20:00 (or on a Sunday): held, tried again in the next window.
    if (!inWaMarketingHours(now)) throw new WaMarketingHoldError('HOURS');
    // A replayed sweep (the first one died after queueing): already queued or sent, nothing more to do.
    if (await this.messages.findByDedupeKey(`wa:mkt:${context.campaignId}:${phone}`)) return;
    const category = await this.prefs.marketingAllowed(customerId).catch(() => null);
    if (category === null) throw new WaMarketingHoldError('PREFERENCE_UNAVAILABLE');
    const verdict = marketingEligibility({
      rows: await this.consent.listForPhone(phone),
      phone,
      peerLastOkAt: await this.consent.peerLastOkAt(WA_PEER_AIWEB),
      now,
      maxAgeSeconds: this.config.whatsapp.peerMaxAgeSeconds,
      categoryMarketing: category,
      earlierMarketingAt: (await this.messages.marketingTimes([phone], new Date(now.getTime() - 30 * DAY_MS))).get(phone) ?? [],
    });
    if (!verdict.ok) {
      throw verdict.reason === 'PEER_STOP_UNKNOWN' ? new WaMarketingHoldError(verdict.reason) : new WaMarketingSkippedError(verdict.reason);
    }
    const outcome = await this.whatsapp.sendMarketing({
      campaignId: context.campaignId,
      customerId,
      phone,
      template: context.waTemplate,
      params: context.params,
    });
    if (outcome === 'FREQUENCY') throw new WaMarketingSkippedError('FREQUENCY');
    if (outcome === 'HOLD_CAP' || outcome === 'HOLD_PAUSED') throw new WaMarketingHoldError(outcome === 'HOLD_CAP' ? 'CAP' : 'PAUSED');
    if (outcome === 'CANCELLED') throw new WaMarketingSkippedError('CANCELLED');
    if (outcome === 'FAILED') throw new Error('META_REFUSED');
  }
}
