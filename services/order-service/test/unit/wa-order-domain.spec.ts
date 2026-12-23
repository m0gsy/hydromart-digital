import {
  WA_MAX_LINE_QUANTITY,
  expectedDeliveryOf,
  offeredWaMethods,
  repeatableLines,
  waDeliveryTiming,
} from '../../src/domain/wa-order';
import type { OperatingHours } from '../../src/domain/opening-hours';

const TZ = 'Asia/Jakarta';
/** A WIB wall-clock time on a given December 2026 day, as the UTC instant. 23 Dec 2026 is a Wednesday. */
const wib = (day: number, hh: number, mm = 0): Date => new Date(Date.UTC(2026, 11, day, hh - 7, mm));
const days = (h: Partial<OperatingHours[string]>): OperatingHours =>
  Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { open: '08:00', close: '17:00', ...h }]));
const SLOTS = ['09.00-11.00', '13.00-15.00', '17.00-19.00'];
const timing = (now: Date, extra: Partial<Parameters<typeof waDeliveryTiming>[0]> = {}) =>
  waDeliveryTiming({ hours: days({}), holidays: [], slots: SLOTS, now, tz: TZ, abandonMinutes: 60, ...extra });

describe('waDeliveryTiming', () => {
  it('is ASAP while the depot is open now and still open an abandon window later', () => {
    expect(timing(wib(23, 10))).toEqual({ kind: 'ASAP' });
    expect(expectedDeliveryOf({ kind: 'ASAP' })).toBe('ASAP');
  });

  it('at 16.20 at a depot open 08.00-17.00 picks 09.00 tomorrow, never 17.00 today', () => {
    const t = timing(wib(23, 16, 20));
    expect(t).toEqual({ kind: 'SLOT', at: wib(24, 9), slot: '09.00-11.00' });
    expect(expectedDeliveryOf(t!)).toBe(wib(24, 9).toISOString());
  });

  it('skips a 09.00 slot at a depot that only opens at 10.00', () => {
    const t = timing(wib(23, 20), { hours: days({ open: '10:00' }) });
    expect(t).toEqual({ kind: 'SLOT', at: wib(24, 13), slot: '13.00-15.00' });
  });

  it('skips a slot that falls in the midday break, and a slot whose abandon window runs into it', () => {
    const hours = days({ breakStart: '12:30', breakEnd: '14:30' });
    // 09.00 tomorrow is fine; ask for the day after by starting after 09.00 has passed.
    const t = timing(wib(24, 11, 50), { hours, slots: ['12.00-13.00', '13.00-15.00', '15.00-16.00'] });
    // 12.00 + 60 min lands in the break, 13.00 is in it: the first good one is 15.00.
    expect(t).toEqual({ kind: 'SLOT', at: wib(24, 15), slot: '15.00-16.00' });
  });

  it('honours a holiday and keeps the 30-minute lead', () => {
    const t = timing(wib(23, 16, 20), { holidays: [{ date: '2026-12-24' }] });
    expect(t).toEqual({ kind: 'SLOT', at: wib(25, 9), slot: '09.00-11.00' });
    // 08.40 at a depot opening 09.00 is closed now; the 09.00 slot is only 20 minutes away.
    const early = timing(wib(23, 8, 40), { hours: days({ open: '09:00' }) });
    expect(early).toEqual({ kind: 'SLOT', at: wib(23, 13), slot: '13.00-15.00' });
  });

  it('is null for a depot with no hours, or closed for the whole horizon', () => {
    expect(timing(wib(23, 10), { hours: {} })).toBeNull();
    expect(timing(wib(23, 10), { hours: null })).toBeNull();
    const allHolidays = [23, 24, 25, 26, 27].map((d) => ({ date: `2026-12-${d}` }));
    expect(timing(wib(23, 10), { holidays: allHolidays })).toBeNull();
    expect(timing(wib(23, 20), { slots: ['not a slot'] })).toBeNull();
  });
});

describe('offeredWaMethods', () => {
  const now = wib(23, 10);
  const slotIn = (minutes: number) => ({ kind: 'SLOT' as const, at: new Date(now.getTime() + minutes * 60_000), slot: 'x' });

  it('offers cash when COD is on and QRIS when the depot has a QRIS image', () => {
    expect(offeredWaMethods({ codEnabled: true, acceptsQris: true, timing: { kind: 'ASAP' }, now })).toEqual(['CASH', 'QRIS']);
    expect(offeredWaMethods({ codEnabled: false, acceptsQris: true, timing: { kind: 'ASAP' }, now })).toEqual(['QRIS']);
    expect(offeredWaMethods({ codEnabled: true, acceptsQris: false, timing: { kind: 'ASAP' }, now })).toEqual(['CASH']);
    expect(offeredWaMethods({ codEnabled: false, acceptsQris: false, timing: { kind: 'ASAP' }, now })).toEqual([]);
  });

  it('offers QRIS for a delivery 19 h 59 m away but not 20 h 1 m away', () => {
    expect(offeredWaMethods({ codEnabled: false, acceptsQris: true, timing: slotIn(19 * 60 + 59), now })).toEqual(['QRIS']);
    expect(offeredWaMethods({ codEnabled: false, acceptsQris: true, timing: slotIn(20 * 60), now })).toEqual(['QRIS']);
    expect(offeredWaMethods({ codEnabled: false, acceptsQris: true, timing: slotIn(20 * 60 + 1), now })).toEqual([]);
  });
});

describe('repeatableLines', () => {
  it('drops the free BOGO gallon of the same product and keeps the paid ones', () => {
    expect(
      repeatableLines([
        { productId: 'galon', quantity: 2, unitPrice: 20000 },
        { productId: 'galon', quantity: 1, unitPrice: 0 },
      ]),
    ).toEqual({ ok: true, lines: [{ productId: 'galon', quantity: 2 }] });
  });

  it('drops a gift of another product', () => {
    expect(
      repeatableLines([
        { productId: 'galon', quantity: 3, unitPrice: 20000 },
        { productId: 'tisu', quantity: 1, unitPrice: 0 },
      ]),
    ).toEqual({ ok: true, lines: [{ productId: 'galon', quantity: 3 }] });
  });

  it('sums two paid lines of one product', () => {
    expect(
      repeatableLines([
        { productId: 'galon', quantity: 2, unitPrice: 20000 },
        { productId: 'cup', quantity: 1, unitPrice: 15000 },
        { productId: 'galon', quantity: 3, unitPrice: 18000 },
      ]),
    ).toEqual({ ok: true, lines: [{ productId: 'galon', quantity: 5 }, { productId: 'cup', quantity: 1 }] });
  });

  it('sends a line over the limit to CS and an all-free order to "no previous order"', () => {
    expect(repeatableLines([{ productId: 'galon', quantity: WA_MAX_LINE_QUANTITY, unitPrice: 1 }]).ok).toBe(true);
    expect(repeatableLines([{ productId: 'galon', quantity: WA_MAX_LINE_QUANTITY + 1, unitPrice: 1 }])).toEqual({
      ok: false,
      reason: 'TOO_LARGE',
    });
    expect(repeatableLines([{ productId: 'galon', quantity: 1, unitPrice: 0 }])).toEqual({ ok: false, reason: 'EMPTY' });
    expect(repeatableLines([])).toEqual({ ok: false, reason: 'EMPTY' });
  });
});
