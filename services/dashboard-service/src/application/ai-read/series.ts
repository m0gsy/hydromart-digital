import { BadRequestException } from '@nestjs/common';

import { dayStartUtc, localDayKey } from '@hydromart/platform';

import { AnswerEnvelope, belumAda, ditahan, ok } from './envelope';
import { PeriodQuery, parsePeriod } from './period';
import { plusDays } from './stretches';

/** HD-AK1: the metrics that answer `bucket=day` (one entry per day of from..to). */
export const BUCKET_METRICS: ReadonlySet<string> = new Set(['P-01', 'P-04', 'P-07', 'G-01', 'U-04', 'U-05', 'C-01']);
/** HD-AK1: the metrics that answer `untilTime` (orders of the day created before a clock time). */
export const UNTIL_TIME_METRICS: ReadonlySet<string> = new Set(['P-01', 'P-04']);
export const MAX_SERIES_DAYS = 62;

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** The 400s of `bucket` and `untilTime`; a no-op without them. */
export function assertSeriesOptions(metricId: string, query: { bucket?: string; untilTime?: string; period?: string }): void {
  if (query.bucket !== undefined) {
    if (query.bucket !== 'day') throw new BadRequestException('bucket hanya boleh bernilai day');
    if (!BUCKET_METRICS.has(metricId)) throw new BadRequestException(`${metricId} tidak bisa dijawab per hari (bucket=day)`);
  }
  if (query.untilTime !== undefined) {
    if (!UNTIL_TIME_METRICS.has(metricId)) throw new BadRequestException(`${metricId} tidak mengenal untilTime`);
    if (query.period !== 'day') throw new BadRequestException('untilTime hanya untuk period=day');
    if (!CLOCK.test(query.untilTime)) throw new BadRequestException('untilTime harus jam WIB HH:MM, 00:00 sampai 23:59');
  }
}

/**
 * The instant `HH:MM` (WIB) of `day`, exclusive end of "created before that time". ponytail: WIB has no
 * daylight saving, so a plain minute offset from the day's start is exact; a zone with DST would need more.
 */
export function untilInstant(day: string, untilTime: string, timeZone: string): Date {
  const [h, m] = untilTime.split(':').map(Number);
  return new Date(dayStartUtc(day, timeZone).getTime() + (h * 60 + m) * 60_000);
}

const AT_ONCE = 5;
/** Metrics that read upstream once per depot (U-04 COD, U-05 shifts): fewer days at once, and a cap on days x depots. */
const PER_DEPOT_SERIES: ReadonlySet<string> = new Set(['U-04', 'U-05']);
const PER_DEPOT_AT_ONCE = 3;
export const MAX_PER_DEPOT_READS = 400;

/**
 * HD-AK1: `bucket=day` answers the metric once per day of `from..to` (at most 62 days) and returns
 * `{ days: [{ date, value }] }` in date order, `{ date, total, byDepot }` under split=depot. Each day is the
 * metric's own single-day answer, so every rule of that metric (scope per day, masking, a closed or provisional
 * day) holds day by day. A day that is not `ok` carries its status and reason, never 0; a day that has not
 * happened yet is belum_ada without asking. Without `bucket` this is just `one(query)`.
 */
export async function answerSeries(
  metricId: string,
  registry: Record<string, { unit: string }>,
  query: PeriodQuery,
  now: Date,
  one: (q: PeriodQuery) => Promise<AnswerEnvelope>,
): Promise<AnswerEnvelope> {
  if (query.bucket === undefined) return one(query);
  if (query.period !== undefined || query.date !== undefined || query.from === undefined || query.to === undefined) {
    throw new BadRequestException('bucket=day butuh from dan to, tanpa period atau date');
  }
  const period = parsePeriod({ from: query.from, to: query.to }, now);
  const days: string[] = [];
  for (let d = period.from; d <= period.to; d = plusDays(d, 1)) days.push(d);
  if (days.length > MAX_SERIES_DAYS) throw new BadRequestException(`bucket=day paling panjang ${MAX_SERIES_DAYS} hari`);
  const ask = (date: string) => one({ period: 'day', date, ...(query.split !== undefined ? { split: query.split } : {}) });
  // An id outside the dictionary is the service's own 404, whatever the days are.
  if (!Object.prototype.hasOwnProperty.call(registry, metricId)) return ask(days[0]);

  const today = localDayKey(now, period.timeZone);
  const asked = days.filter((d) => d <= today);
  const answers = new Map<string, AnswerEnvelope>();
  const perDepot = PER_DEPOT_SERIES.has(metricId);
  let rest = asked;
  if (perDepot && asked.length > 0) {
    // The first day tells how many depots are in scope: days x depots is the number of upstream reads.
    const head = await ask(asked[0]);
    answers.set(asked[0], head);
    if (days.length * Math.max(1, head.scope.depotIds.length) > MAX_PER_DEPOT_READS) {
      throw new BadRequestException('Seri terlalu besar: kurangi rentang tanggal atau depot.');
    }
    rest = asked.slice(1);
  }
  const atOnce = perDepot ? PER_DEPOT_AT_ONCE : AT_ONCE;
  for (let i = 0; i < rest.length; i += atOnce) {
    const part = rest.slice(i, i + atOnce);
    (await Promise.all(part.map(ask))).forEach((a, k) => answers.set(part[k], a));
  }
  const first = [...answers.values()];
  const entries = days.map((date) => {
    const a = answers.get(date);
    if (!a) return { date, status: 'belum_ada', reason: 'Hari ini belum terjadi.' };
    if (a.status !== 'ok') return { date, status: a.status, reason: a.reason };
    return entryOf(a, date, query.split !== undefined);
  });
  const base = {
    metricId,
    period,
    scope: {
      depotIds: [...new Set(first.flatMap((a) => a.scope.depotIds))].sort(),
      legalEntityIds: [...new Set(first.flatMap((a) => a.scope.legalEntityIds))].sort(),
    },
    unit: registry[metricId].unit,
    asOf: now,
    label: first.find((a) => a.status === 'ok')?.label,
  };
  if (first.some((a) => a.status === 'ok')) return ok(base, { days: entries });
  const why = first.find((a) => a.reason)?.reason ?? 'Rentang ini belum terjadi.';
  return first.length > 0 && first.every((a) => a.status === 'ditahan') ? ditahan(base, why) : belumAda(base, why);
}

/** One ok day as an entry: the value, or the split's own total and byDepot. */
function entryOf(a: AnswerEnvelope, date: string, split: boolean) {
  return split ? { date, ...(a.value as { total: unknown; byDepot: unknown }) } : { date, value: a.value };
}
