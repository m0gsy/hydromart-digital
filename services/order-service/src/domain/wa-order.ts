import { startOfLocalDay } from '@hydromart/platform';

import type { WaPaymentMethod } from '../application/ports/order.repository';
import { SCHEDULE_HORIZON_DAYS, SCHEDULE_MIN_LEAD_MINUTES, slotStartMinutes } from './delivery-schedule';
import { Holiday, OperatingHours, isOpenAt } from './opening-hours';

/**
 * WhatsApp ordering (plan v3): when a WhatsApp order is delivered. ASAP is stored like an order
 * with no chosen time (deliveryWindow and scheduledFor null); a SLOT like a checkout booking.
 */
export type WaDeliveryTiming = { kind: 'ASAP' } | { kind: 'SLOT'; at: Date; slot: string };

/** QRIS is offered only when delivery starts within this long: a PENDING QRIS payment expires at 24 h. */
export const WA_QRIS_MAX_LEAD_HOURS = 20;
/** One line of a WhatsApp order may not exceed this many items (more goes through CS). */
export const WA_MAX_LINE_QUANTITY = 20;

/**
 * ASAP when the depot is open now AND still open `abandonMinutes` later (the CREATED sweep would
 * otherwise cancel an order nobody could accept in time). Otherwise the first delivery slot that
 * starts at least SCHEDULE_MIN_LEAD_MINUTES from now, within SCHEDULE_HORIZON_DAYS, at an instant the
 * depot is open and still open `abandonMinutes` later. Null = the depot is closed for the whole
 * horizon or has no opening hours (`isOpenAt` reads empty hours as closed).
 */
export function waDeliveryTiming(input: {
  hours: OperatingHours | null | undefined;
  holidays: Holiday[] | null | undefined;
  slots: string[];
  now: Date;
  tz: string;
  abandonMinutes: number;
}): WaDeliveryTiming | null {
  const { hours, holidays, now, tz } = input;
  const openThrough = (at: Date): boolean =>
    isOpenAt(hours, holidays, at, tz) &&
    isOpenAt(hours, holidays, new Date(at.getTime() + input.abandonMinutes * 60_000), tz);
  if (openThrough(now)) return { kind: 'ASAP' };

  const starts = input.slots
    .map((slot) => ({ slot, minutes: slotStartMinutes(slot) }))
    .filter((s): s is { slot: string; minutes: number } => s.minutes !== null)
    .sort((a, b) => a.minutes - b.minutes);
  const earliest = now.getTime() + SCHEDULE_MIN_LEAD_MINUTES * 60_000;
  const horizon = now.getTime() + SCHEDULE_HORIZON_DAYS * 86_400_000;
  for (let d = 0; d <= SCHEDULE_HORIZON_DAYS; d += 1) {
    const day = startOfLocalDay(new Date(now.getTime() + d * 86_400_000), tz);
    for (const { slot, minutes } of starts) {
      const at = new Date(day.getTime() + minutes * 60_000);
      if (at.getTime() < earliest || at.getTime() > horizon) continue;
      if (openThrough(at)) return { kind: 'SLOT', at, slot };
    }
  }
  return null;
}

/** 'ASAP', or the slot start as ISO: what a quote promised, compared again at place. */
export const expectedDeliveryOf = (timing: WaDeliveryTiming): string =>
  timing.kind === 'ASAP' ? 'ASAP' : timing.at.toISOString();

/**
 * The pay buttons a summary may show. Cash when cash-on-delivery is switched on; QRIS when the depot
 * has a QRIS image and delivery starts within WA_QRIS_MAX_LEAD_HOURS (ASAP counts as now).
 */
export function offeredWaMethods(input: {
  codEnabled: boolean;
  acceptsQris: boolean;
  timing: WaDeliveryTiming;
  now: Date;
}): WaPaymentMethod[] {
  const methods: WaPaymentMethod[] = [];
  if (input.codEnabled) methods.push('CASH');
  const startsAt = input.timing.kind === 'ASAP' ? input.now.getTime() : input.timing.at.getTime();
  if (input.acceptsQris && startsAt - input.now.getTime() <= WA_QRIS_MAX_LEAD_HOURS * 3_600_000) {
    methods.push('QRIS');
  }
  return methods;
}

/**
 * "Pesan lagi": the lines of the last order to order again. Only paid lines (unitPrice > 0): a
 * BOGO free gallon and a bundle gift are stored at price 0 and are priced again by today's promos.
 * Quantities are summed per product. A line over WA_MAX_LINE_QUANTITY sends the customer to CS.
 */
export function repeatableLines(
  items: readonly { productId: string; quantity: number; unitPrice: number }[],
): { ok: true; lines: { productId: string; quantity: number }[] } | { ok: false; reason: 'EMPTY' | 'TOO_LARGE' } {
  const byProduct = new Map<string, number>();
  for (const item of items) {
    if (!(item.unitPrice > 0) || !(item.quantity > 0)) continue;
    byProduct.set(item.productId, (byProduct.get(item.productId) ?? 0) + item.quantity);
  }
  if (byProduct.size === 0) return { ok: false, reason: 'EMPTY' };
  const lines = [...byProduct].map(([productId, quantity]) => ({ productId, quantity }));
  if (lines.some((l) => l.quantity > WA_MAX_LINE_QUANTITY)) return { ok: false, reason: 'TOO_LARGE' };
  return { ok: true, lines };
}
