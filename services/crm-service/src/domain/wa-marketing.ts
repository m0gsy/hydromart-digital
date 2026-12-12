import { localDayKey, localHour } from '@hydromart/platform';

import { WaConsentRow, canSendMarketing, consentState } from './wa-consent';

/**
 * HD-24: the rules a marketing message on number 1 must pass, as pure functions (the sender and the campaign
 * sweep call the same ones). Same shape as the AI web's number-3 gate, weekly because a promo is not asked for by name.
 */

/** At most 1 marketing message per phone in 7 days and 3 in 30 (rolling). */
export const WA_MARKETING_LIMITS = { perWeek: 1, perMonth: 3 } as const;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `sentAt` are the times of the phone's earlier marketing messages that still count (QUEUED, SENT, DELIVERED, READ;
 * never SKIPPED, CANCELLED or FAILED, and never UTILITY). A message exactly 7 (or 30) days old no longer counts.
 */
export function marketingFrequencyOk(sentAt: readonly Date[], now: Date): boolean {
  const within = (days: number) => sentAt.filter((t) => now.getTime() - t.getTime() < days * DAY_MS).length;
  return within(7) < WA_MARKETING_LIMITS.perWeek && within(30) < WA_MARKETING_LIMITS.perMonth;
}

/** 08:00 up to (not including) 20:00 WIB, Monday to Saturday. */
export function inWaMarketingHours(now: Date): boolean {
  const hour = localHour(now);
  // tz-ok: the key is already the WIB date, read as a UTC-midnight date only to get its weekday
  const weekday = new Date(`${localDayKey(now)}T00:00:00Z`).getUTCDay();
  return weekday !== 0 && hour >= 8 && hour < 20;
}

export type MarketingRefusal = 'NO_CONSENT' | 'STOPPED' | 'PEER_STOP_UNKNOWN' | 'CATEGORY_OFF' | 'FREQUENCY';

/**
 * May this phone get a marketing message now? Consent (marketing grant on number 1, no newer STOP, fresh AI web peer),
 * utility consent on number 1 too, the customer-service `categories.marketing` flag (fail closed: only an explicit
 * `true` passes; it is NOT consent, the ledger is), then frequency. Quiet hours are the caller's, they only delay.
 */
export function marketingEligibility(input: {
  rows: readonly WaConsentRow[];
  phone: string;
  peerLastOkAt: Date | null;
  now: Date;
  maxAgeSeconds: number;
  categoryMarketing: boolean | null;
  earlierMarketingAt: readonly Date[];
}): { ok: true } | { ok: false; reason: MarketingRefusal } {
  const consent = canSendMarketing(input);
  if (!consent.ok) return consent;
  if (consentState(input.rows, input.phone, 'UTILITY') !== 'GRANTED') return { ok: false, reason: 'NO_CONSENT' };
  if (input.categoryMarketing !== true) return { ok: false, reason: 'CATEGORY_OFF' };
  if (!marketingFrequencyOk(input.earlierMarketingAt, input.now)) return { ok: false, reason: 'FREQUENCY' };
  return { ok: true };
}

const rupiah = (n: number): string => `Rp${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;

/** The offer line of the marketing template, from a voucher: "diskon 10 persen maksimal Rp15.000 untuk belanja mulai Rp50.000". */
export function describeVoucher(v: {
  discountType: string;
  value: number;
  minSpend: number;
  maxDiscount: number | null;
  minUnits?: number | null;
}): string {
  const head =
    v.discountType === 'PERCENTAGE'
      ? `diskon ${v.value} persen`
      : v.discountType === 'FIXED'
        ? `potongan ${rupiah(v.value)}`
        : v.discountType === 'FREE_UNIT'
          ? `gratis ${v.value} galon`
          : 'gratis ongkir';
  const cap = v.discountType === 'PERCENTAGE' && v.maxDiscount ? ` maksimal ${rupiah(v.maxDiscount)}` : '';
  const min = v.minSpend > 0 ? ` untuk belanja mulai ${rupiah(v.minSpend)}` : '';
  const units = v.minUnits ? ` dengan minimal beli ${v.minUnits} galon` : '';
  return head + cap + min + units;
}
