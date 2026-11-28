import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';

import { localMonthKey } from '@hydromart/platform';

import { CrmConfigService } from '../../config/crm-config.service';
import { WaNeedsHqApprovalError, WaOfferInvalidError, WaCapShortError, WaStopListStaleError } from '../../domain/errors';
import { estimatedCostIdr } from '../../domain/wa-cost';
import { inWaMarketingHours, marketingEligibility } from '../../domain/wa-marketing';
import { VoucherOffer, offerRefusal, offerSnapshot } from '../../domain/wa-offer';
import { normalizeWaPhone } from '../../domain/wa-phone';
import { WA_NUMBER_1 } from '../../domain/wa-replies';
import { ActivitySegmentPort } from '../ports/activity-segment.port';
import { CampaignRecord } from '../ports/campaign.repository';
import { DirectoryRecipient } from '../ports/customer-directory.port';
import { NotificationPreferencePort } from '../ports/notification-preference.port';
import { VoucherOfferPort } from '../ports/voucher-offer.port';
import { WaCapRepository, WaConsentRepository, WaMessageRepository } from '../ports/wa.repository';
import { CRM_TOKENS } from '../tokens';
import { WA_PEER_AIWEB } from './whatsapp-consent.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const PHONES_PER_READ = 200;
const PREFS_IN_FLIGHT = 8;

export type WaExcluded = Record<'NO_CONSENT' | 'STOPPED' | 'FREQUENCY' | 'NO_ACCOUNT', number>;

export interface WaAudience {
  eligible: Array<{ customerId: string; phone: string; name: string }>;
  excluded: WaExcluded;
}

export interface WaPreview {
  eligible: number;
  excluded: WaExcluded;
  /** null = no rate entered yet ("Tarif belum diisi"). */
  estimatedCostIdr: number | null;
  roomThisMonth: number;
}

export interface WaResults {
  queued: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  failedCodes: Record<string, number>;
  /** Cancelled before Meta had it (a STOP landed first, or consent ended). */
  cancelled: number;
  /** Passed over before a message was made, by reason (consent, frequency, ...). */
  skipped: Record<string, number>;
  /** Asked to stop within 24 h after the message ("berhenti setelah pesan", the quality warning). */
  stoppedAfter: number;
  /** null = no rate entered ("Tarif belum diisi"). */
  costIdr: number | null;
  /** Approximate ("perkiraan"): recipients who ordered in the days since the first send; null = under one full day. */
  ordersSince: { days: number; customers: number } | null;
}

const first = (name: string | null): string => name?.trim().split(/\s+/)[0] || 'Pelanggan';

/** HD-24: WhatsApp promo campaigns on number 1: the audience, the offer, the approval checks and the results. */
@Injectable()
export class WhatsappCampaignService {
  private readonly logger = new Logger(WhatsappCampaignService.name);

  constructor(
    private readonly config: CrmConfigService,
    @Inject(CRM_TOKENS.WaConsentRepository) private readonly consent: WaConsentRepository,
    @Inject(CRM_TOKENS.WaMessageRepository) private readonly messages: WaMessageRepository,
    @Inject(CRM_TOKENS.WaCapRepository) private readonly caps: WaCapRepository,
    @Inject(CRM_TOKENS.NotificationPreference) private readonly prefs: NotificationPreferencePort,
    @Inject(CRM_TOKENS.VoucherOffer) private readonly offers: VoucherOfferPort,
    @Inject(CRM_TOKENS.ActivitySegment) private readonly activity: ActivitySegmentPort,
  ) {}

  /** Off, a WhatsApp campaign answers 404 like every other promo route. */
  requireOn(): void {
    if (!this.config.whatsapp.marketing) throw new NotFoundException();
  }

  /** The sweep touches WhatsApp campaigns only while promo is on and it is 08:00 to 20:00 WIB, not Sunday. */
  sweepOpen(now: Date): boolean {
    return this.config.whatsapp.marketing && inWaMarketingHours(now);
  }

  /** The voucher and the template parameters fixed at create. Refuses with the reason the offer cannot go out. */
  async offerFor(code: string, depotId: string | null, depotName: string, now: Date): Promise<{ offer: VoucherOffer; params: Record<string, string> }> {
    const offer = await this.offers.byCode(code.trim().toUpperCase());
    const refusal = offerRefusal(offer, depotId, now);
    if (refusal) throw new WaOfferInvalidError(refusal);
    return { offer: offer!, params: offerSnapshot(offer as VoucherOffer & { validUntil: Date }, depotName) };
  }

  /**
   * The sweep re-checks the offer every tick; one that cannot be read or is no longer valid holds the campaign, and the
   * reason is logged. The 24 h rule is not applied here: a voucher that is still valid is sent until it ends.
   */
  async offerStillValid(campaign: CampaignRecord, now: Date): Promise<boolean> {
    let refusal: string | null;
    try {
      refusal = offerRefusal(await this.offers.byCode(campaign.offerSnapshot?.code ?? ''), campaign.depotId ?? null, now, true);
    } catch (e) {
      refusal = `UNREADABLE (${(e as Error).message})`;
    }
    if (refusal) this.logger.warn(`campaign ${campaign.id} waits: voucher ${refusal}`);
    return refusal === null;
  }

  /** The people of the candidate list a promo may reach now, and why the rest are left out. */
  async audience(candidates: readonly DirectoryRecipient[], now: Date): Promise<WaAudience> {
    const excluded: WaExcluded = { NO_CONSENT: 0, STOPPED: 0, FREQUENCY: 0, NO_ACCOUNT: 0 };
    const people = new Map<string, { customerId: string; phone: string; name: string }>();
    for (const c of candidates) {
      const phone = normalizeWaPhone(c.phone);
      if (!phone) excluded.NO_ACCOUNT += 1;
      else people.set(phone, { customerId: c.customerId, phone, name: c.name });
    }
    const phones = [...people.keys()];
    const rows = [];
    const times = new Map<string, Date[]>();
    for (let i = 0; i < phones.length; i += PHONES_PER_READ) {
      const chunk = phones.slice(i, i + PHONES_PER_READ);
      rows.push(...(await this.consent.listForPhones(chunk)));
      for (const [phone, at] of await this.messages.marketingTimes(chunk, new Date(now.getTime() - 30 * DAY_MS))) times.set(phone, at);
    }
    const peerLastOkAt = await this.consent.peerLastOkAt(WA_PEER_AIWEB);
    const base = { rows, peerLastOkAt, now, maxAgeSeconds: this.config.whatsapp.peerMaxAgeSeconds };
    const eligible: WaAudience['eligible'] = [];
    const judge = async (p: { customerId: string; phone: string; name: string }): Promise<void> => {
      const early = marketingEligibility({ ...base, phone: p.phone, categoryMarketing: true, earlierMarketingAt: [] });
      let verdict: ReturnType<typeof marketingEligibility> = early;
      if (early.ok) {
        // Fails closed: a preference that cannot be read leaves the person out.
        const category = await this.prefs.marketingAllowed(p.customerId).catch(() => false);
        verdict = marketingEligibility({ ...base, phone: p.phone, categoryMarketing: category, earlierMarketingAt: times.get(p.phone) ?? [] });
      }
      if (verdict.ok) eligible.push(p);
      else if (verdict.reason === 'PEER_STOP_UNKNOWN') throw new WaStopListStaleError();
      else excluded[verdict.reason === 'STOPPED' || verdict.reason === 'FREQUENCY' ? verdict.reason : 'NO_CONSENT'] += 1;
    };
    const all = [...people.values()];
    for (let i = 0; i < all.length; i += PREFS_IN_FLIGHT) await Promise.all(all.slice(i, i + PREFS_IN_FLIGHT).map(judge));
    return { eligible, excluded };
  }

  /** This month's MARKETING room (0 with no cap row or while paused) and the HQ rate, if any. */
  async room(now: Date): Promise<{ room: number; rateIdr: number | null }> {
    const cap = await this.caps.getCap(WA_NUMBER_1, 'MARKETING');
    if (!cap || cap.paused) return { room: 0, rateIdr: cap?.rateIdr ?? null };
    const used = (await this.caps.listCounters(localMonthKey(now))).find((c) => c.category === 'MARKETING')?.messages ?? 0;
    return { room: Math.max(0, cap.monthlyMessages - used), rateIdr: cap.rateIdr };
  }

  async preview(audience: WaAudience, now: Date): Promise<WaPreview> {
    const { room, rateIdr } = await this.room(now);
    return {
      eligible: audience.eligible.length,
      excluded: audience.excluded,
      estimatedCostIdr: estimatedCostIdr(audience.eligible.length, rateIdr),
      roomThisMonth: room,
    };
  }

  /** Kirim on a WhatsApp campaign: a second HQ person, promo on, the offer still good, room for everyone. */
  async assertSendable(campaign: CampaignRecord, approverId: string | undefined, now: Date): Promise<void> {
    this.requireOn();
    if (!approverId || approverId === campaign.createdBy) throw new WaNeedsHqApprovalError(true);
    const code = campaign.offerSnapshot?.code ?? '';
    const refusal = offerRefusal(await this.offers.byCode(code), campaign.depotId ?? null, now);
    if (refusal) throw new WaOfferInvalidError(refusal);
    const { room } = await this.room(now);
    if (room < campaign.totalRecipients) throw new WaCapShortError(room, campaign.totalRecipients);
  }

  /** The per-recipient template parameters: the fixed ones plus the first name. */
  paramsFor(campaign: CampaignRecord, name: string | null): Record<string, string> {
    return { ...campaign.offerSnapshot, name: first(name) };
  }

  /** Counts only, from `wa_messages` by campaign, the recipients and the consent ledger. */
  async results(campaign: CampaignRecord, now: Date): Promise<WaResults> {
    const msgs = await this.messages.campaignMessages(campaign.id);
    const count = (...statuses: string[]): number => msgs.filter((m) => statuses.includes(m.status)).length;
    const failedCodes: Record<string, number> = {};
    for (const m of msgs.filter((x) => x.status === 'FAILED')) failedCodes[m.errorCode ?? 'UNKNOWN'] = (failedCodes[m.errorCode ?? 'UNKNOWN'] ?? 0) + 1;
    const skipped: Record<string, number> = {};
    for (const r of campaign.recipients.filter((x) => x.status === 'SKIPPED')) {
      const reason = r.error ?? 'UNKNOWN';
      skipped[reason] = (skipped[reason] ?? 0) + 1;
    }
    const sent = count('SENT', 'DELIVERED', 'READ');
    const { rateIdr } = await this.room(now);

    const sentAt = new Map(msgs.filter((m) => m.sentAt).map((m) => [m.phone, m.sentAt as Date]));
    let stoppedAfter = 0;
    const phones = [...sentAt.keys()];
    for (let i = 0; i < phones.length; i += PHONES_PER_READ) {
      for (const row of await this.consent.listForPhones(phones.slice(i, i + PHONES_PER_READ))) {
        const at = sentAt.get(row.phone) as Date;
        if (!row.granted && row.purpose === 'MARKETING' && row.recordedAt > at && row.recordedAt.getTime() - at.getTime() <= DAY_MS) stoppedAfter += 1;
      }
    }

    return {
      queued: count('QUEUED'),
      sent,
      delivered: count('DELIVERED', 'READ'),
      read: count('READ'),
      failed: count('FAILED'),
      failedCodes,
      cancelled: count('CANCELLED'),
      skipped,
      stoppedAfter,
      costIdr: estimatedCostIdr(sent, rateIdr),
      ordersSince: await this.ordersSince(campaign, [...sentAt.values()], now),
    };
  }

  /** (b) the approximate count: recipients who ordered within the full days since the first send (at most 7). */
  private async ordersSince(campaign: CampaignRecord, sentAts: Date[], now: Date): Promise<WaResults['ordersSince']> {
    if (sentAts.length === 0) return null;
    const firstSend = Math.min(...sentAts.map((d) => d.getTime()));
    const days = Math.min(7, Math.floor((now.getTime() - firstSend) / DAY_MS));
    if (days < 1) return null;
    try {
      const ordered = new Set(await this.activity.customersIn({ recencyDays: days, ...(campaign.depotId ? { depotId: campaign.depotId } : {}) }));
      return { days, customers: campaign.recipients.filter((r) => r.customerId && ordered.has(r.customerId)).length };
    } catch (e) {
      this.logger.warn(`orders-since of ${campaign.id} unavailable: ${(e as Error).message}`);
      return null;
    }
  }
}
