import { localDayKey } from '@hydromart/platform';

import { describeVoucher } from './wa-marketing';

/** A voucher as promo-service reports it for a WhatsApp offer (`exhausted` = usage limit or budget used up). */
export interface VoucherOffer {
  id: string;
  code: string;
  discountType: string;
  value: number;
  minSpend: number;
  maxDiscount: number | null;
  validFrom: Date | null;
  validUntil: Date | null;
  depotId: string | null;
  audience: string;
  active: boolean;
  /** "Beli N galon"; absent from a promo-service that predates it. */
  minUnits?: number | null;
  exhausted: boolean;
}

export type OfferRefusal = 'NOT_FOUND' | 'INACTIVE' | 'NOT_STARTED' | 'NO_END' | 'EXPIRED' | 'ENDS_SOON' | 'EXHAUSTED' | 'GRANTED_ONLY' | 'OTHER_DEPOT';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * May this voucher be offered by a campaign of `depotId` (null = network-wide) right now? H-8: no end date, or less
 * than 24 h left, is not offered. A GRANTED code belongs to its holders only, which a campaign audience cannot
 * prove, so it is refused (ponytail: grant lookup per recipient if a GRANTED promo is ever wanted).
 */
export function offerRefusal(
  offer: VoucherOffer | null,
  depotId: string | null,
  now: Date,
  /** The sweep: a voucher that is still valid is not held for having under 24 h left (that rule is for create and Kirim). */
  sweep = false,
): OfferRefusal | null {
  if (!offer) return 'NOT_FOUND';
  if (!offer.active) return 'INACTIVE';
  if (offer.audience === 'GRANTED') return 'GRANTED_ONLY';
  if (offer.depotId !== null && offer.depotId !== depotId) return 'OTHER_DEPOT';
  if (offer.validFrom && offer.validFrom > now) return 'NOT_STARTED';
  if (!offer.validUntil) return 'NO_END';
  if (offer.validUntil <= now) return 'EXPIRED';
  if (!sweep && offer.validUntil.getTime() - now.getTime() < DAY_MS) return 'ENDS_SOON';
  return offer.exhausted ? 'EXHAUSTED' : null;
}

/** The parameters fixed at create; the recipient's name is added at send. `validUntil` reads dd/mm/yyyy in WIB. */
export function offerSnapshot(offer: VoucherOffer & { validUntil: Date }, depotName: string): Record<string, string> {
  return {
    depotName,
    offerText: describeVoucher(offer),
    code: offer.code,
    validUntil: localDayKey(offer.validUntil).split('-').reverse().join('/'),
  };
}
