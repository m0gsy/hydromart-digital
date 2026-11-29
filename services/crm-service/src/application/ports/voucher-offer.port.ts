import { VoucherOffer } from '../../domain/wa-offer';

/**
 * HD-24: the voucher a WhatsApp campaign offers, read from promo-service (it owns validity, budget and limits).
 * `null` = no such code. THROWS when promo-service cannot answer: "no voucher" must never be what an outage says.
 */
export interface VoucherOfferPort {
  byCode(code: string): Promise<VoucherOffer | null>;
}
