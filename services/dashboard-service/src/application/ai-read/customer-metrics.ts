import { BadRequestException, Inject, Injectable } from '@nestjs/common';

import { AuthenticatedUser, addLocalDays, dayStartUtc, localDayKey } from '@hydromart/platform';

import { AiCustomerSourcesPort } from '../ports/ai-customer-sources.port';
import { AiStockSourcesPort } from '../ports/ai-stock-sources.port';
import { DASHBOARD_TOKENS } from '../tokens';
import { CumulativeScopeService, heldBackNote } from './cumulative-scope.service';
import { AnswerEnvelope } from './envelope';
import {
  DOWN,
  GroupCtx,
  GroupMetricMeta,
  NO_SCOPE,
  SMALL_GROUP_REASON,
  TOO_MANY,
  fitsOneRead,
  openGroup,
  OPEN_MONTH_REASON,
  isOpen,
  peopleCount,
  round5,
  sourceSpans,
} from './group-context';
import { SMALL_GROUP_FLAG, SMALL_GROUP_MIN, suppressSmallGroups } from './masking';
import { PeriodQuery, parsePeriod } from './period';
import { ReadScopeService } from './scope.service';
import { depotsOn, plusDays } from './stretches';

/**
 * HD-6 H3, the customer metrics of the dictionary (section 3.5). Every one of them counts PEOPLE, so:
 *  - no name, phone or address is ever read, only counts;
 *  - a group of 1 or 2 people is held back (`kurang dari 3`), and a published total that would give a
 *    held-back cell away by subtraction holds its smallest neighbour back too (masking.ts);
 *  - except C-08, a metric is answered for ONE whole calendar month only, so two answers never
 *    overlap and a month cannot be subtracted from a week to isolate the few people between them;
 *  - only a CLOSED month is answered, and only from the 8th of the next month (owner, 25 Nov 2026: late
 *    cancellations settle first; `isOpen` in group-context.ts): a running month's count, watched day by
 *    day, steps by the one person who ordered that day;
 *  - C-06 is a total as of a date, so it is answered only as of the last day of a closed month, with every
 *    cell and the total rounded to a multiple of 5; C-08's sizes and cells are ALWAYS rounded to 5 too,
 *    because the exact repeat/active of C-05 minus an exact cohort diagonal would give a held row away.
 */
export const CUSTOMER_METRICS = {
  'C-01': { unit: 'orang', month: true, oneMonth: true, dailyMaxDays: 7 },
  'C-02': { unit: 'orang', month: true, oneMonth: true },
  'C-03': { unit: 'akun', month: true, oneMonth: true },
  'C-04': { unit: 'orang', month: true, oneMonth: true },
  'C-05': { unit: 'orang, persen', month: true, oneMonth: true },
  'C-06': { unit: 'orang', month: true, oneMonth: true },
  'C-07': { unit: 'skor', month: true, oneMonth: true },
  'C-08': { unit: 'orang, persen', month: true },
  'C-09': { unit: 'Rp', month: true, oneMonth: true },
  'C-10': { unit: 'bintang', month: true, oneMonth: true },
  // HD-AK3b: about now, for ONE depot, so no month rule (see `stopped`).
  'C-11': { unit: 'orang, galon per minggu' },
} as const satisfies Record<string, GroupMetricMeta>;
export type CustomerMetricId = keyof typeof CUSTOMER_METRICS;
export const CUSTOMER_METRIC_IDS = Object.keys(CUSTOMER_METRICS) as CustomerMetricId[];

const SEGMENT_ACTIVE_DAYS = 30;
const SEGMENT_RISK_DAYS = 60;
/** C-11: the before window is this many days; a regular customer is one who averages at least one order a week in it. */
const REGULARS_BEFORE_DAYS = 28;
/** C-11: the since window must be at least this many complete days, or a weekly buyer who has not come yet looks stopped. */
const REGULARS_MIN_SINCE_DAYS = 7;
/** C-11: without a quality hold, the cut is this many days ago. */
const REGULARS_DEFAULT_DAYS = 14;
const r1 = (n: number): number => Math.round(n * 10) / 10;
const pct = (part: number, whole: number): number => Math.round((part / whole) * 1000) / 10;

@Injectable()
export class CustomerMetricsService {
  constructor(
    private readonly scopes: ReadScopeService,
    private readonly cumulative: CumulativeScopeService,
    @Inject(DASHBOARD_TOKENS.AiCustomerSources) private readonly sources: AiCustomerSourcesPort,
    @Inject(DASHBOARD_TOKENS.AiStockSources) private readonly stock: AiStockSourcesPort,
  ) {}

  async answer(metricId: string, user: AuthenticatedUser, query: PeriodQuery, now: Date = new Date()): Promise<AnswerEnvelope> {
    // C-11 is about NOW (today, WIB): a period sent is still validated (a nonsense one is a 400), the answer is today's.
    const now11 = metricId === 'C-11';
    if (now11 && (query.period !== undefined || query.from !== undefined || query.to !== undefined || query.date !== undefined)) parsePeriod(query, now);
    // Before any read: an id outside the dictionary is still the 404 of openGroup.
    if (!now11 && query.depotId !== undefined && Object.prototype.hasOwnProperty.call(CUSTOMER_METRICS, metricId)) throw new BadRequestException('depotId hanya untuk C-11');
    const c = await openGroup(this.scopes, CUSTOMER_METRICS, 'pelanggan', metricId, user, now11 ? { period: 'day' } : query, now);
    switch (metricId as CustomerMetricId) {
      case 'C-03':
        return c.none('Jumlah akun baru belum bisa dibaca dari sini: auth-service belum punya jalur baca internal untuk hitungan akun, dan akun tidak punya depot untuk dipotong menurut cakupan Anda.');
      case 'C-07':
        return c.held('Skor risiko churn adalah angka per orang (kelompok 1 orang) dan sebuah perkiraan; tidak dijawab per pelanggan. Pakai C-06 untuk hitungan menurut hari sejak pesanan terakhir.');
      case 'C-09':
        return c.held('Nilai seumur hidup adalah angka per pelanggan (kelompok 1 orang); aturan masking menahannya (kurang dari 3).');
      default:
        break;
    }
    if (c.scope.spans.length === 0) return c.none(NO_SCOPE);
    if (now11) return this.stopped(c, query.depotId);
    // Owner decision 1 Dec 2026: C-01 alone is also answered per day (provisional), so a day is not "an open month".
    if (isOpen(c) && !c.daily) {
      // C-06 is as of a date: the month is not settled yet (from the 8th of the next month), so there is no as-of to give.
      return metricId === 'C-06' ? c.none('C-06 dijawab per hari terakhir bulan yang sudah ditutup, mulai tanggal 8 bulan berikutnya; bulan ini belum boleh dijawab.') : c.held(OPEN_MONTH_REASON);
    }
    switch (metricId as CustomerMetricId) {
      case 'C-01':
      case 'C-02':
      case 'C-04':
      case 'C-05':
        return this.window(metricId as CustomerMetricId, c);
      case 'C-06':
        return this.segments(c);
      case 'C-08':
        return this.cohorts(c);
      default:
        return this.ratings(c);
    }
  }

  /**
   * C-11 (HD-AK3b): the regular customers of ONE depot who stopped buying since X, anonymous. X is the WIB day the
   * depot's active quality hold started, else 14 days ago. Complete days only (today never counts): before is the 28
   * days up to X, since is X up to today. A hold younger than 7 days is not judged. order-service sends rows with no
   * identity; fewer than 3 stopped people is held back as a whole (owner decision 5).
   */
  private async stopped(c: GroupCtx, depotId: string | undefined): Promise<AnswerEnvelope> {
    const depots = depotsOn(c.scope, c.today);
    // A uuid may arrive in capitals; an unreadable depot and a missing one answer alike, so existence never leaks.
    const asked = depotId?.toLowerCase();
    if (asked !== undefined && !depots.includes(asked)) return c.held('Depot ini tidak ada dalam cakupan baca Anda.');
    const one = asked ?? depots[0];
    if (asked === undefined && depots.length !== 1) {
      throw new BadRequestException('Pelanggan rutin berhenti dijawab untuk satu depot; sebutkan depotId, atau pakai akun yang hanya membaca satu depot.');
    }
    const split = await this.cumulative.split(c.user, [one], c.today);
    if (split.readable.length === 0) return c.held(`Depot ini baru boleh dibaca belum lama ini; riwayat pesanannya sebelum itu bukan hak baca Anda${heldBackNote(split.heldBack)}.`);
    const tz = c.period.timeZone;
    const holds = await this.stock.holds([one]);
    if (!holds) return c.none(DOWN);
    const hold = holds.find((h) => h.depotId === one);
    if (hold && Number.isNaN(Date.parse(hold.startedAt))) return c.none(DOWN);
    const since = hold ? localDayKey(new Date(hold.startedAt), tz) : plusDays(c.today, -REGULARS_DEFAULT_DAYS);
    const days = Math.round((Date.parse(`${c.today}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) / 86_400_000); // tz-ok: calendar days as UTC midnights
    if (days < REGULARS_MIN_SINCE_DAYS) {
      return c.none(`Hold baru ${Math.max(days, 0)} hari; pelanggan rutin dinilai setelah ${REGULARS_MIN_SINCE_DAYS} hari.`);
    }
    const regulars = await this.sources.regularCustomers(one, {
      beforeFrom: dayStartUtc(plusDays(since, -REGULARS_BEFORE_DAYS), tz).toISOString(),
      sinceFrom: dayStartUtc(since, tz).toISOString(),
      until: dayStartUtc(c.today, tz).toISOString(),
    });
    if (!regulars) return c.none(DOWN);
    const beforeWeeks = REGULARS_BEFORE_DAYS / 7;
    const sinceWeeks = days / 7;
    const lost = regulars
      // fewer than half the weekly gallons of before; exactly half is not stopped (integers: gallonsSince/sinceWeeks < gallonsBefore/beforeWeeks/2)
      .filter((r) => r.gallonsSince * beforeWeeks * 2 < r.gallonsBefore * sinceWeeks)
      .map((r) => ({ r, drop: r.gallonsBefore / beforeWeeks - r.gallonsSince / sinceWeeks }))
      .sort((a, b) => b.drop - a.drop || (a.r.lastOrderOn ?? '').localeCompare(b.r.lastOrderOn ?? ''));
    if (lost.length > 0 && lost.length < SMALL_GROUP_MIN) return c.held(SMALL_GROUP_REASON);
    return c.ok(
      {
        since,
        sinceReason: hold ? 'hold' : 'default',
        people: lost.length,
        gallonsPerWeekLost: r1(lost.reduce((n, x) => n + x.drop, 0)),
        rows: lost.map(({ r }, i) => ({
          label: `Pelanggan rutin ${String(i + 1).padStart(2, '0')}`,
          ordersPerWeekBefore: r1(r.ordersBefore / beforeWeeks),
          gallonsPerWeekBefore: r1(r.gallonsBefore / beforeWeeks),
          gallonsPerWeekSince: r1(r.gallonsSince / sinceWeeks),
          lastOrderOn: r.lastOrderOn,
        })),
      },
      `pelanggan rutin yang berhenti di depot ini: pelanggan bernama dengan paling sedikit ${REGULARS_BEFORE_DAYS / 7} pesanan (rata-rata satu per minggu) selama ${REGULARS_BEFORE_DAYS} hari sebelum ${since}, yang galon per minggunya sejak ${since} sampai kemarin kurang dari separuh galon per minggu sebelumnya; ${since} adalah ${hold ? 'awal hold mutu air yang sedang aktif' : `${REGULARS_DEFAULT_DAYS} hari lalu (tidak ada hold)`}; hanya hari penuh yang dihitung (hari ini tidak); pesanan dan galon dihitung seperti P-04 dan G-01. Baris tanpa nama atau nomor: nama dan nomor hanya di HYDROMART. 0 orang adalah jawaban nyata; 1 atau 2 orang ditahan`,
    );
  }

  private async window(id: CustomerMetricId, c: GroupCtx): Promise<AnswerEnvelope> {
    const spans = sourceSpans(c.scope, c.period.timeZone);
    if (!fitsOneRead(spans)) return c.none(TOO_MANY);
    const w = await this.sources.customerWindow(spans, c.period.fromAt);
    if (!w) return c.none(DOWN);
    if (id === 'C-01') {
      return peopleCount(
        c,
        w.newCustomers,
        (c.daily ? 'angka sementara (hari atau rentang pendek, belum menunggu pembatalan yang terlambat); ' : '') +
          `pelanggan baru: orang (akun pelanggan, bukan pembeli tanpa nama di kasir) yang pesanan pertamanya di seluruh jaringan, selain BATAL dan VOID, jatuh pada ${c.daily ? 'periode ini' : 'bulan ini'}; dicatat pada depot pesanan pertama itu`,
      );
    }
    if (id === 'C-02') {
      const depots = new Set(spans.map((s) => s.depotId));
      if (depots.size !== 1) return c.held('Pelanggan baru depot tidak dijumlahkan antar depot (orang yang sama bisa baru di dua depot); tanyakan untuk satu depot, atau pakai C-01 untuk jaringan.');
      const [depotId] = [...depots];
      const row = w.newAtDepot.find((r) => r.depotId === depotId);
      return peopleCount(c, row?.customers ?? 0, 'pelanggan baru depot: orang yang pesanan pertamanya di depot ini jatuh pada bulan ini, walau sudah pernah membeli di depot lain');
    }
    if (id === 'C-04') {
      return peopleCount(c, w.active, 'pelanggan aktif: pelanggan bernama dengan paling sedikit satu pesanan bukan BATAL/VOID pada bulan ini, dihitung sekali walau memesan di beberapa depot');
    }
    // C-05: buyers of the month who had ordered before it, anywhere in the network.
    if (w.active === 0) return c.none('Tidak ada pembeli bernama pada bulan ini.');
    const m = suppressSmallGroups(
      [
        { key: 'berulang', people: w.repeat },
        { key: 'pertama kali pada bulan ini', people: w.active - w.repeat },
      ],
      w.active,
    );
    if (m.cells.every((cell) => cell.flag)) return c.held(SMALL_GROUP_REASON);
    const clean = m.cells.every((cell) => !cell.flag) && m.total !== null;
    return c.ok(
      {
        cells: m.cells,
        total: m.total,
        ratePct: clean ? pct(w.repeat, w.active) : null,
      },
      'pelanggan berulang: pembeli bulan ini yang sudah pernah memesan sebelum bulan ini di depot mana pun; tingkat berulang = berulang / semua pembeli bulan ini. Kelompok kurang dari 3 orang ditahan',
    );
  }

  /** C-06: customers by days since their last order, as of the end of the month (or today while it runs). */
  private async segments(c: GroupCtx): Promise<AnswerEnvelope> {
    const asOf = c.period.to < c.today ? c.period.to : c.today;
    const split = await this.cumulative.split(c.user, depotsOn(c.scope, asOf), asOf);
    if (split.readable.length === 0) {
      return split.heldBack.length > 0
        ? c.held(`Semua depot yang boleh Anda baca baru boleh dibaca belum lama ini; riwayat pesanan sebelum itu bukan hak baca Anda${heldBackNote(split.heldBack)}.`)
        : c.none('Tidak ada depot yang boleh Anda baca pada hari terakhir periode ini.');
    }
    if (split.readable.length > 100) return c.none(TOO_MANY);
    const tz = c.period.timeZone;
    const s = await this.sources.segments(split.readable, {
      riskSince: dayStartUtc(plusDays(asOf, -SEGMENT_RISK_DAYS), tz).toISOString(),
      activeSince: dayStartUtc(plusDays(asOf, -SEGMENT_ACTIVE_DAYS), tz).toISOString(),
      until: addLocalDays(dayStartUtc(asOf, tz), 1, tz).toISOString(),
    });
    if (!s) return c.none(DOWN);
    const total = s.active + s.atRisk + s.inactive;
    if (total === 0) return c.none('Belum ada pelanggan bernama yang pernah memesan di depot ini.');
    const m = suppressSmallGroups(
      [
        { key: 'aktif', people: s.active },
        { key: 'berisiko', people: s.atRisk },
        { key: 'tidak aktif', people: s.inactive },
      ],
      total,
    );
    if (m.cells.every((cell) => cell.flag || cell.value === 0) && m.cells.some((cell) => cell.flag)) return c.held(SMALL_GROUP_REASON);
    // Always a multiple of 5: a total as of two dates subtracts into the people who moved between them.
    const cells = m.cells.map((cell) => (cell.value === null ? cell : { ...cell, value: round5(cell.value) }));
    return c.ok(
      {
        asOf,
        cells,
        // every non-empty cell is held or none is, so a total that survives the all-held check above is never null
        total: round5(m.total as number),
        heldBackDepots: split.heldBack.length,
      },
      `pelanggan menurut hari sejak pesanan terakhir (bukan BATAL/VOID) di depot yang boleh Anda baca pada ${asOf}: aktif sampai ${SEGMENT_ACTIVE_DAYS} hari, berisiko ${SEGMENT_ACTIVE_DAYS + 1} sampai ${SEGMENT_RISK_DAYS} hari, tidak aktif lebih dari ${SEGMENT_RISK_DAYS} hari; semua pesanan sampai hari itu dihitung, sepanjang waktu, hanya di depot yang seluruh riwayatnya boleh Anda baca. Semua angka dibulatkan ke kelipatan 5 (total per tanggal bisa dikurangkan antar tanggal); jendela "aktif" ${SEGMENT_ACTIVE_DAYS} hari ini bukan bulan kalender C-04, jadi keduanya tidak boleh dibandingkan pas. Kelompok kurang dari 3 orang ditahan${heldBackNote(split.heldBack)}`,
    );
  }

  /**
   * C-08: retention by cohort. A cohort with ANY cell held back (fewer than 3 people, or 1 or 2 who
   * did not come back) is held back whole: its published cells would give the held one away.
   */
  private async cohorts(c: GroupCtx): Promise<AnswerEnvelope> {
    const spans = sourceSpans(c.scope, c.period.timeZone);
    if (!fitsOneRead(spans)) return c.none(TOO_MANY);
    const cells = await this.sources.cohorts(spans);
    if (!cells) return c.none(DOWN);
    if (cells.length === 0) return c.none('Tidak ada pelanggan baru pada bulan-bulan ini.');
    const byCohort = new Map<string, Map<number, number>>();
    for (const cell of cells) byCohort.set(cell.cohort, (byCohort.get(cell.cohort) ?? new Map()).set(cell.monthIndex, cell.customers));
    const small = (n: number): boolean => n < SMALL_GROUP_MIN;
    const cohorts = [...byCohort.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([cohort, months]) => {
        const size = months.get(0) ?? 0;
        const rows = [...months.entries()].filter(([i]) => i > 0).sort((a, b) => a[0] - b[0]);
        // 1 or 2 who did not return are a group too small to name as well (near-total retention shows them).
        const heldRow = small(size) || rows.some(([, n]) => small(n) || (size - n > 0 && small(size - n)));
        if (heldRow) return { cohort, size: null, flag: SMALL_GROUP_FLAG, months: [] };
        return {
          cohort,
          size: round5(size),
          months: rows.map(([monthIndex, n]) => ({ monthIndex, customers: round5(n), ratePct: pct(round5(n), round5(size)) })),
        };
      });
    if (cohorts.every((x) => x.size === null)) return c.held(SMALL_GROUP_REASON);
    return c.ok(
      { cohorts },
      'kohort = bulan pesanan pertama seumur hidup (WIB), pelanggan bernama; persen = yang memesan lagi pada bulan ke-n dibagi ukuran kohort. Hanya pesanan di depot dan hari yang boleh Anda baca yang dihitung. Ukuran kohort dan semua selnya SELALU dibulatkan ke kelipatan 5, persen dari angka yang dibulatkan (angka pas dari C-05 dikurangi diagonal kohort pas akan membuka satu baris yang ditahan). Kohort yang salah satu selnya kurang dari 3 orang (atau yang tidak kembali kurang dari 3) ditahan utuh',
    );
  }

  /** C-10: stars of the reviews of the month's orders, weighted by review (the mean of all of them). */
  private async ratings(c: GroupCtx): Promise<AnswerEnvelope> {
    const spans = sourceSpans(c.scope, c.period.timeZone);
    if (!fitsOneRead(spans)) return c.none(TOO_MANY);
    const r = await this.sources.ratings(spans);
    if (!r) return c.none(DOWN);
    if (r.reviews === 0) return c.none('Belum ada ulasan pada pesanan bulan ini.');
    if (r.reviewers < SMALL_GROUP_MIN) return c.held(SMALL_GROUP_REASON);
    return c.ok(
      { averageStars: Math.round((r.ratingSum / r.reviews) * 10) / 10, reviews: r.reviews },
      'rata-rata bintang ulasan atas pesanan yang dibuat bulan ini, dari semua ulasan sama bobotnya; ulasan dari paling sedikit 3 pelanggan berbeda',
    );
  }
}
