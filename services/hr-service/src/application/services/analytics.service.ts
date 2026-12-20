import { Inject, Injectable, Optional } from '@nestjs/common';
import { can } from '@hydromart/access';
import { AuthenticatedUser, depotScopeIds, localDayKey } from '@hydromart/platform';

import { Prisma } from '../../../prisma/generated/client';
import { HrConfigService } from '../../config/hr-config.service';
import { calendarDayText } from '../../domain/calendar';
import { CsvCell, toCsv } from '../../domain/csv';
import { LEAVE_TYPE_LABEL } from '../../domain/leave';
import { allocatePayroll } from '../../domain/payroll-allocation';
import {
  ANNOUNCE_DIMENSION_WORD,
  ANNOUNCE_LEVEL_WORD,
  ASSET_STATUS_WORD,
  ASSET_TYPE_WORD,
  ATTENDANCE_STATUS_WORD,
  DEPOT_UNNAMED,
  LEAVE_STATUS_WORD,
  PAYROLL_STATUS_WORD,
  dateTimeText,
  periodLabel,
  wordOf,
} from '../../domain/report-words';
import { bpjsEmployerCosts } from '../../domain/statutory';
import { DEPOT_DIRECTORY_PORT, DepotDirectoryPort } from '../ports/depot-directory.port';
import {
  ANALYTICS_REPOSITORY,
  AnalyticsRepository,
  EndingEmployment,
  ExpiringDocument,
  GroupCount,
} from '../ports/analytics.repository';

export interface ReportData {
  headers: string[];
  rows: CsvCell[][];
}

/** CA-1-47: how far ahead the dashboard warns about a document that stops being valid. */
export const DOCUMENT_EXPIRY_WARNING_DAYS = 30;

const dec = (d: Prisma.Decimal | null): number => (d ? d.toNumber() : 0);

/** The employer BPJS lines a slip was priced with (HD-6 A7), or null when it carries none. */
function storedEmployerLines(memo: unknown): { label: string; amountIdr: number }[] | null {
  const lines = (memo as { lines?: unknown } | null)?.lines;
  if (!Array.isArray(lines)) return null;
  return lines.filter(
    (l): l is { label: string; amountIdr: number } =>
      typeof l?.label === 'string' && typeof l?.amountIdr === 'number',
  );
}
// tz-ok: only ever applied to @db.Date columns (joinDate, workDate, effectiveDate…), which
// Prisma reads back as UTC-midnight — the slice IS the local date.
const isoDate = (d: Date | null): string => (d ? d.toISOString().slice(0, 10) : '');
// The same @db.Date columns read for people, "6 Juli 2026". Only the employee export keeps
// isoDate: that file is the import template read back.
const dayText = (d: Date | null): string => (d ? calendarDayText(d) : '');

export interface HrDashboard {
  depotId: string | null;
  periodMonth: string;
  workDate: string;
  headcount: { total: number; byStatus: GroupCount[]; byEmploymentStatus: GroupCount[] };
  attendanceToday: GroupCount[];
  payroll: {
    totals: {
      gross: number;
      totalBonus: number;
      totalDeduction: number;
      net: number;
      count: number;
    };
    byStatus: GroupCount[];
  };
  /**
   * CA-1-47: documents that have expired, or expire within 30 days. Rides on the payload
   * the dashboard already fetches — nothing new to fail, and the one screen HR opens every
   * morning is where a lapsed licence has to appear if it is to be seen at all.
   */
  documentsExpiring: ExpiringDocument[];
  /**
   * CA-1-43: fixed-term contracts and probations that have run out, or run out within 30
   * days. Same payload and same window as the documents above — an HR officer plans a
   * renewal and a document reissue in the same sitting.
   */
  employmentsEnding: EndingEmployment[];
}

/** Compact per-depot HR summary for the owner franchise dashboard (Fase 5). */
export interface HrDepotSummary {
  depotId: string;
  workDate: string;
  periodMonth: string;
  lateToday: number;
  absentToday: number;
  presentToday: number;
  /** Net payroll month-to-date (IDR) for the depot. */
  payrollMtdNet: number;
  /** CA-2-59: BASE + ALLOWANCE before deductions — what the employer spends on wages. */
  payrollMtdGross: number;
  /**
   * Payslips generated for the period month at this depot. 0 with staff on the books means
   * the month's payroll has not been run yet, so its wages are UNKNOWN, not zero (flow 5a).
   */
  payrollCount: number;
  /** HD-6 H2: payslips of the month not yet APPROVED or PAID; the batch route only (0 elsewhere). */
  payrollDraftCount: number;
  /** HD-6 H2: employees with an APPROVED/PAID slip for the month, and employees the month is waiting for (batch route only). */
  payrollFinalCount: number;
  payrollExpectedCount: number;
  activeHeadcount: number;
}

/** HR dashboard aggregations + CSV report exports. All read-only; depot-scoped for locked roles. */
@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(ANALYTICS_REPOSITORY) private readonly repo: AnalyticsRepository,
    private readonly config: HrConfigService,
    @Optional() @Inject(DEPOT_DIRECTORY_PORT) private readonly directory?: DepotDirectoryPort,
  ) {}

  async dashboard(
    user: AuthenticatedUser,
    query: { depotId?: string; periodMonth?: string },
  ): Promise<HrDashboard> {
    const depotIds = depotScopeIds(user, query.depotId);
    const workDate = this.today();
    const periodMonth = query.periodMonth ?? workDate.slice(0, 7);
    const workDateUtc = new Date(`${workDate}T00:00:00.000Z`);
    // payrollRead, not hrPayroll: reading the totals is wider than running payroll (2026-11-19).
    const mayReadPayroll = can('payrollRead', user.role);

    // CA-1-47 and CA-1-43: 30 days is a renewal window, not a deadline — a SIM or a contract takes
    // longer than a week to replace, and anything already past its date is included.
    const expiryCutoff = new Date(workDateUtc);
    expiryCutoff.setUTCDate(expiryCutoff.getUTCDate() + DOCUMENT_EXPIRY_WARNING_DAYS);

    const [
      byStatus,
      byEmploymentStatus,
      attendanceToday,
      payrollTotals,
      payrollByStatus,
      documentsExpiring,
      employmentsEnding,
    ] = await Promise.all([
      this.repo.headcountByStatus(depotIds),
      this.repo.headcountByEmploymentStatus(depotIds),
      this.repo.attendanceByStatus(workDateUtc, depotIds),
      // F2: the dashboard is open to all of `hrView`, which includes roles with no payroll
      // read. Their payroll block is zeroed WITHOUT asking the repository, so the figures
      // never leave the database for them.
      mayReadPayroll
        ? this.repo.payrollTotals(periodMonth, depotIds)
        : Promise.resolve({ gross: 0, totalBonus: 0, totalDeduction: 0, net: 0, count: 0 }),
      mayReadPayroll ? this.repo.payrollByStatus(periodMonth, depotIds) : Promise.resolve([]),
      this.repo.expiringDocuments(expiryCutoff, depotIds),
      this.repo.endingEmployments(expiryCutoff, depotIds),
    ]);

    return {
      depotId: depotIds && depotIds.length === 1 ? depotIds[0] : null,
      periodMonth,
      workDate,
      headcount: {
        /*
         * CA-1-61 — "Total Karyawan" counted people who had left.
         *
         * `byStatus` groups every row in the table, RESIGNED included, and the total was
         * its sum. So the first number on the HR dashboard grew every time somebody quit,
         * and the headcount a manager plans against — and that sits above an attendance
         * figure counted only over people who still work here — was wrong upward, quietly,
         * for the life of the depot.
         *
         * ACTIVE and INACTIVE both count: an inactive employee is still on the books
         * (suspended, on unpaid leave) and still has a record to plan around. RESIGNED is
         * the one who is gone.
         */
        total: byStatus
          .filter((g) => g.key !== 'RESIGNED')
          .reduce((sum, g) => sum + g.count, 0),
        byStatus,
        byEmploymentStatus,
      },
      attendanceToday,
      payroll: { totals: payrollTotals, byStatus: payrollByStatus },
      documentsExpiring,
      employmentsEnding,
    };
  }

  /**
   * Compact per-depot HR summary (Fase 5) — late/absent today + payroll MTD net +
   * active headcount. No user scoping: the caller (dashboard-service BFF, internal key)
   * has already resolved the owner's depots and asks per depot.
   */
  /**
   * The same summary for MANY depots in three queries (audit S-1). The owner dashboard
   * used to call `depotSummary` once per owned depot — three queries and one HTTP
   * round-trip each. Depots with no rows still get a row, all zeroes, because the
   * dashboard renders one card per depot and a missing card reads as a broken page.
   */
  async depotSummaryMany(depotIds: string[], month?: string): Promise<HrDepotSummary[]> {
    const workDate = this.today();
    // CA-2-59: the network P&L asks about a month that has usually already closed, and
    // reading THIS month's payroll into a report headed "Juli" is the same fiction the
    // single-depot route was fixed for in S2. The attendance counts stay "today" either
    // way — they are a live queue, not a period figure — and the rows say which month.
    const periodMonth = month ?? workDate.slice(0, 7);
    if (depotIds.length === 0) return [];
    const facts = await this.repo.depotSummaryFacts(
      new Date(`${workDate}T00:00:00.000Z`),
      periodMonth,
      depotIds,
    );
    return depotIds.map((depotId) => ({
      depotId,
      workDate,
      periodMonth,
      lateToday: facts.get(depotId)?.lateToday ?? 0,
      absentToday: facts.get(depotId)?.absentToday ?? 0,
      presentToday: facts.get(depotId)?.presentToday ?? 0,
      payrollMtdNet: facts.get(depotId)?.payrollMtdNet ?? 0,
      payrollMtdGross: facts.get(depotId)?.payrollMtdGross ?? 0,
      payrollCount: facts.get(depotId)?.payrollCount ?? 0,
      payrollDraftCount: facts.get(depotId)?.payrollDraftCount ?? 0,
      payrollFinalCount: facts.get(depotId)?.payrollFinalCount ?? 0,
      payrollExpectedCount: facts.get(depotId)?.payrollExpectedCount ?? 0,
      activeHeadcount: facts.get(depotId)?.activeHeadcount ?? 0,
    }));
  }

  /**
   * `periodMonth` ('YYYY-MM') overrides which month the payroll total is read for.
   *
   * The owner dashboard wants the running month and passes nothing. order-service's monthly
   * review asks about a month that has usually already closed, and reading THIS month's
   * payroll into a report headed "Juli" is how a P&L quietly becomes fiction. The attendance
   * counts stay "today" either way — they are a live queue, not a period figure — and the
   * response says which month it answered for.
   */
  async depotSummary(depotId: string, month?: string): Promise<HrDepotSummary> {
    const workDate = this.today();
    const periodMonth = month ?? workDate.slice(0, 7);
    const workDateUtc = new Date(`${workDate}T00:00:00.000Z`);
    const [attendanceToday, payroll, headcount] = await Promise.all([
      this.repo.attendanceByStatus(workDateUtc, [depotId]),
      this.repo.payrollTotals(periodMonth, [depotId]),
      this.repo.headcountByStatus([depotId]),
    ]);
    const count = (key: string): number => attendanceToday.find((g) => g.key === key)?.count ?? 0;
    return {
      depotId,
      workDate,
      periodMonth,
      lateToday: count('LATE'),
      absentToday: count('ABSENT'),
      presentToday: count('PRESENT'),
      payrollMtdNet: payroll.net,
      payrollMtdGross: payroll.gross,
      payrollCount: payroll.count,
      payrollDraftCount: 0,
      payrollFinalCount: 0,
      payrollExpectedCount: 0,
      activeHeadcount: headcount.find((g) => g.key === 'ACTIVE')?.count ?? 0,
    };
  }

  async employeeReport(user: AuthenticatedUser, depotIdParam?: string): Promise<ReportData> {
    const depotIds = depotScopeIds(user, depotIdParam);
    const mayReadPay = can('payrollRead', user.role);
    const rows = await this.repo.employeesForReport(depotIds);
    /*
     * CA-1-62. This answered 11 of the import template's 29 columns. An HR officer who
     * exported the directory, edited it in Excel and imported it back lost the other 18 —
     * NIK, NPWP, both BPJS numbers, the bank account, PTKP status, the contract dates, the
     * emergency contact. That is an employee's entire payroll and tax identity, and the
     * screen offered the round trip as if it were lossless.
     *
     * The two labels a human reads — department code and shift name — are resolved rather
     * than joined: `departmentId` and `shiftId` are plain uuid columns with no Prisma
     * relation. `supervisorCode` needs no query at all; the supervisor is another row in
     * this same result set.
     *
     * `depotCode` is the ONE template column still missing, and deliberately: depot codes
     * live in depot-service, and a report must not gain a new way to fail. The export is
     * depot-scoped, so the value is constant and known to whoever ran it. Recorded on the
     * row rather than papered over.
     */
    const [departmentCodes, shiftNames] = await Promise.all([
      this.repo.departmentCodesByIds(rows.map((e) => e.departmentId).filter((v): v is string => !!v)),
      this.repo.shiftNamesByIds(rows.map((e) => e.shiftId).filter((v): v is string => !!v)),
    ]);
    const codeById = new Map(rows.map((e) => [e.id, e.employeeCode]));
    return {
      headers: [
        'employeeCode',
        'fullName',
        'phone',
        'email',
        'position',
        'departmentCode',
        'role',
        'employmentStatus',
        'salaryType',
        'dailyRate',
        'monthlyRate',
        'status',
        'joinDate',
        'contractEndDate',
        'exitDate',
        'supervisorCode',
        'shiftName',
        'nik',
        'birthDate',
        'gender',
        'address',
        'ptkpStatus',
        'npwp',
        'bpjsKes',
        'bpjsTk',
        'bankName',
        'bankAccount',
        'emergencyName',
        'emergencyPhone',
      ],
      rows: rows.map((e) => [
        e.employeeCode,
        e.fullName,
        e.phone,
        e.email,
        e.position,
        (e.departmentId && departmentCodes.get(e.departmentId)) ?? '',
        e.role,
        e.employmentStatus,
        e.salaryType,
        // The template keeps its columns; the pay in them is payrollRead's (2026-11-19).
        mayReadPay ? dec(e.dailyRate) : '',
        mayReadPay ? dec(e.monthlyRate) : '',
        e.status,
        isoDate(e.joinDate),
        isoDate(e.contractEndDate),
        isoDate(e.exitDate),
        (e.supervisorId && codeById.get(e.supervisorId)) ?? '',
        (e.shiftId && shiftNames.get(e.shiftId)) ?? '',
        e.nik ?? '',
        isoDate(e.birthDate),
        e.gender ?? '',
        e.address ?? '',
        e.ptkpStatus ?? '',
        e.npwp ?? '',
        e.bpjsKes ?? '',
        e.bpjsTk ?? '',
        e.bankName ?? '',
        e.bankAccount ?? '',
        e.emergencyName ?? '',
        e.emergencyPhone ?? '',
      ]),
    };
  }

  async attendanceReport(
    user: AuthenticatedUser,
    query: { depotId?: string; from: string; to: string },
  ): Promise<ReportData> {
    const depotIds = depotScopeIds(user, query.depotId);
    const rows = await this.repo.attendanceForReport(
      new Date(query.from),
      new Date(query.to),
      depotIds,
    );
    // HD-6 A7: months whose raw rows the retention scrub already deleted survive as one
    // monthly count per person (written first, see anonymiseRetentionEligible). Appended after
    // the daily rows; the date column carries the month and the last five columns the counts (PENDING days are in no count, as in the daily rows).
    const rollups =
      (await this.repo.attendanceRollupsForReport?.(
        query.from.slice(0, 7),
        query.to.slice(0, 7),
        depotIds,
      )) ?? [];
    return {
      headers: [
        'Tanggal',
        'Kode karyawan',
        'Nama',
        'Status',
        'Jam masuk',
        'Jam pulang',
        'Menit terlambat',
        'Menit kerja',
        'Rekap hadir',
        'Rekap telat',
        'Rekap absen',
        'Rekap cuti',
        'Rekap libur',
      ],
      rows: [
        ...rows.map((a): CsvCell[] => [
          dayText(a.workDate),
          a.employee.employeeCode,
          a.employee.fullName,
          wordOf(ATTENDANCE_STATUS_WORD, a.status),
          this.clock(a.checkInAt),
          this.clock(a.checkOutAt),
          a.lateMinutes,
          a.workingMinutes ?? '',
          '',
          '',
          '',
          '',
          '',
        ]),
        ...rollups.map((r): CsvCell[] => [
          periodLabel(r.month),
          r.employeeCode,
          r.fullName,
          'Rekap bulanan',
          '',
          '',
          '',
          '',
          r.present,
          r.late,
          r.absent,
          r.leave,
          r.holiday,
        ]),
      ],
    };
  }

  async payrollReport(
    user: AuthenticatedUser,
    query: { depotId?: string; periodMonth: string },
  ): Promise<ReportData> {
    const depotIds = depotScopeIds(user, query.depotId);
    const rows = await this.repo.payrollForReport(query.periodMonth, depotIds);
    // With the split on, one more column says which depot carries what - a slip lent across
    // depots would otherwise export as a single line that looks like one depot's cost.
    let split: Map<string, { depotId: string; days: number; net: number }[]> | null = null;
    let names = new Map<string, string>();
    if (this.config.depotAssignmentEnabled && this.repo.sharesForPayrolls) {
      split = await this.repo.sharesForPayrolls(
        rows.map((p) => p.id),
        depotIds,
      );
      const ids = [...split.values()].flat().map((s) => s.depotId);
      names = (await this.directory?.names(ids)) ?? names;
    }
    const alloc = (id: string): string =>
      (split?.get(id) ?? [])
        .map((s) => `${names.get(s.depotId) ?? DEPOT_UNNAMED}: ${s.net} (${s.days} hari)`)
        .join('; ');
    return {
      headers: [
        'Periode',
        'Kode karyawan',
        'Nama',
        'Status',
        'Gaji kotor',
        'Total bonus',
        'Total potongan',
        'Gaji bersih',
        'Hari hadir',
        ...(split ? ['Alokasi depot'] : []),
      ],
      rows: rows.map((p) => [
        periodLabel(p.periodMonth),
        p.employee.employeeCode,
        p.employee.fullName,
        wordOf(PAYROLL_STATUS_WORD, p.status),
        dec(p.gross),
        dec(p.totalBonus),
        dec(p.totalDeduction),
        dec(p.net),
        p.presentDays,
        ...(split ? [alloc(p.id)] : []),
      ]),
    };
  }

  /**
   * What the company pays in BPJS on top of the wages for a month: Kesehatan, JHT, JP, JKK and
   * JKM, the employer's half. A COST report - nothing here is on a payslip or in anyone's net.
   *
   * Computed on the whole slip's gross (the wage ceilings belong to the person, not to a depot),
   * on the rates of the employee's OWN depot (HD-6 A7), then divided between the depots in
   * proportion to the gross each carries, by the same largest-remainder rule the payroll split
   * uses. A slip with no stored split is the home depot's alone. A slip generated since A7
   * carries the memo it was priced with and the report reads that; an older slip or imported
   * history is re-priced here from its employee's depot rates. Head-office and finance only: a depot reader would see a share-narrowed
   * gross, and a ceiling applied to a fragment is the wrong number.
   */
  async employerCostReport(
    _user: AuthenticatedUser,
    query: { periodMonth: string },
  ): Promise<ReportData> {
    const ratesFor = new Map<string | null, ReturnType<AnalyticsService['depotRates']>>();
    const rows = await this.repo.payrollForReport(query.periodMonth, undefined);
    const ids = rows.map((p) => p.employeeId);
    const enrolled = (await this.repo.enrollmentFor?.(ids)) ?? new Map();
    const split =
      this.config.depotAssignmentEnabled && this.repo.sharesForPayrolls
        ? await this.repo.sharesForPayrolls(rows.map((p) => p.id))
        : new Map<string, { depotId: string; days: number; net: number; gross?: number }[]>();
    const names = (await this.directory?.names([...split.values()].flat().map((s) => s.depotId))) ?? new Map();

    const lineLabels = [
      'BPJS Kesehatan (perusahaan)',
      'BPJS JHT (perusahaan)',
      'BPJS Jaminan Pensiun (perusahaan)',
      'BPJS JKK (perusahaan)',
      'BPJS JKM (perusahaan)',
    ];
    const out: CsvCell[][] = [];
    let grand = 0;
    for (const p of rows) {
      const e = enrolled.get(p.employeeId) ?? { kes: false, tk: false };
      const gross = dec(p.gross);
      const depotId = p.employee.depotId ?? null;
      if (!ratesFor.has(depotId)) ratesFor.set(depotId, this.depotRates(depotId));
      const lines =
        storedEmployerLines(p.employerMemo) ??
        bpjsEmployerCosts(
          {
            grossIdr: gross,
            ptkpStatus: null,
            hasNpwp: true,
            enrolledHealth: e.kes,
            enrolledEmployment: e.tk,
          },
          ratesFor.get(depotId)!,
        );
      const total = lines.reduce((a, l) => a + l.amountIdr, 0);
      grand += total;
      const parts = split.get(p.id) ?? [];
      let byDepot = '';
      if (parts.length > 1 && total > 0) {
        const home = parts[0]!.depotId;
        const alloc = allocatePayroll({
          homeDepotId: home,
          gross: total,
          totalBonus: 0,
          totalDeduction: 0,
          net: total,
          grossWeights: parts.map((s) => ({ depotId: s.depotId, weight: Math.max(0, s.gross ?? 0) })),
        });
        byDepot = alloc
          .map((a) => `${names.get(a.depotId) ?? DEPOT_UNNAMED}: ${a.gross}`)
          .join('; ');
      }
      out.push([
        periodLabel(p.periodMonth),
        p.employee.employeeCode,
        p.employee.fullName,
        wordOf(PAYROLL_STATUS_WORD, p.status),
        gross,
        ...lineLabels.map((l) => lines.find((x) => x.label === l)?.amountIdr ?? 0),
        total,
        byDepot,
      ]);
    }
    out.push(['', '', 'TOTAL', '', '', '', '', '', '', '', grand, '']);
    return {
      headers: [
        'Periode',
        'Kode karyawan',
        'Nama',
        'Status',
        'Gaji kotor',
        'Kesehatan',
        'JHT',
        'Jaminan Pensiun',
        'JKK',
        'JKM',
        'Total beban perusahaan',
        'Beban per depot',
      ],
      rows: out,
    };
  }

  /** The statutory + employer BPJS rates one depot's payslips are priced with. */
  private depotRates(depotId: string | null) {
    return { ...this.config.statutoryRates(depotId), ...this.config.employerRates(depotId) };
  }

  // ── C4 reports ──────────────────────────────────────────────────────

  /** Only days somebody arrived late, worst first. An absence is not a lateness. */
  async lateReport(
    user: AuthenticatedUser,
    query: { depotId?: string; from: string; to: string },
  ): Promise<ReportData> {
    const depotIds = depotScopeIds(user, query.depotId);
    const rows = await this.repo.lateForReport(new Date(query.from), new Date(query.to), depotIds);
    return {
      headers: ['Tanggal', 'Kode karyawan', 'Nama', 'Jam masuk', 'Menit terlambat'],
      rows: rows.map((a) => [
        dayText(a.workDate),
        a.employee.employeeCode,
        a.employee.fullName,
        this.clock(a.checkInAt),
        a.lateMinutes,
      ]),
    };
  }

  async leaveReport(
    user: AuthenticatedUser,
    query: { depotId?: string; from: string; to: string },
  ): Promise<ReportData> {
    const depotIds = depotScopeIds(user, query.depotId);
    const rows = await this.repo.leaveForReport(new Date(query.from), new Date(query.to), depotIds);
    return {
      headers: [
        'Kode karyawan',
        'Nama',
        'Jenis',
        'Mulai',
        'Selesai',
        'Hari kerja',
        'Status',
        'Alasan',
        'Catatan keputusan',
      ],
      rows: rows.map((l) => [
        l.employee.employeeCode,
        l.employee.fullName,
        wordOf(LEAVE_TYPE_LABEL, l.type),
        dayText(l.startDate),
        dayText(l.endDate),
        l.workingDays,
        wordOf(LEAVE_STATUS_WORD, l.status),
        l.reason,
        l.decisionNote ?? '',
      ]),
    };
  }

  async performanceReport(
    user: AuthenticatedUser,
    query: { depotId?: string; periodMonth: string },
  ): Promise<ReportData> {
    const depotIds = depotScopeIds(user, query.depotId);
    const rows = await this.repo.performanceForReport(query.periodMonth, depotIds);
    return {
      headers: [
        'Periode',
        'Kode karyawan',
        'Nama',
        'Skor',
        'Skor kehadiran',
        'Skor kedisiplinan',
        'Skor penjualan',
        'Catatan manajer',
      ],
      rows: rows.map((r) => [
        periodLabel(r.periodMonth),
        r.employee.employeeCode,
        r.employee.fullName,
        dec(r.score),
        // Blank, not 0: the component had nothing to measure that period (C2).
        r.attendanceScore === null ? '' : r.attendanceScore.toNumber(),
        r.disciplineScore === null ? '' : r.disciplineScore.toNumber(),
        r.salesScore === null ? '' : r.salesScore.toNumber(),
        r.managerNote ?? '',
      ]),
    };
  }

  async assetReport(user: AuthenticatedUser, depotIdParam?: string): Promise<ReportData> {
    const depotIds = depotScopeIds(user, depotIdParam);
    const rows = await this.repo.assetsForReport(depotIds);
    return {
      headers: [
        'Kode',
        'Jenis',
        'Nama',
        'Merek',
        'Nomor seri',
        'Nilai',
        'Status',
        'Kode pemegang',
        'Nama pemegang',
      ],
      rows: rows.map((a) => [
        a.code,
        wordOf(ASSET_TYPE_WORD, a.type),
        a.name,
        a.brand ?? '',
        a.serialNo ?? '',
        dec(a.value),
        wordOf(ASSET_STATUS_WORD, a.status),
        a.holder?.employeeCode ?? '',
        a.holder?.fullName ?? '',
      ]),
    };
  }

  /*
   * CA-1-31. This took no caller, and its DTO carried no depot — so the console's depot
   * picker sent one, `forbidNonWhitelisted` rejected it, and the export 400'd for anybody
   * who had scoped the page to a depot. Widening the DTO alone would have swapped a broken
   * export for a leaking one: without the scope below, a supervisor pinned to one depot
   * downloads the whole network's announcement reach.
   *
   * The DTO used to say "Announcements are network-wide by nature". They are not: CA-1-29
   * settled that for the list, and this is the same data one route over.
   */
  async announcementReport(
    user: AuthenticatedUser,
    query: { from: string; to: string; depotId?: string },
  ): Promise<ReportData> {
    const rows = await this.repo.announcementsForReport(
      new Date(query.from),
      new Date(query.to),
      depotScopeIds(user, query.depotId),
    );
    // A target's value is a depot or a department id: the file says the name, never the id.
    const targets = rows.flatMap((a) => a.targets);
    const valuesOf = (dimension: string): string[] =>
      targets.flatMap((t) => (t.dimension === dimension && t.value ? [t.value] : []));
    const [depotNames, departmentCodes] = await Promise.all([
      this.directory?.names(valuesOf('DEPOT')),
      this.repo.departmentCodesByIds(valuesOf('DEPARTMENT')),
    ]);
    const target = (t: { dimension: string; value: string | null }): string => {
      const dimension = wordOf(ANNOUNCE_DIMENSION_WORD, t.dimension);
      if (t.dimension === 'DEPOT') {
        const name = t.value ? depotNames?.get(t.value) : undefined;
        return name ? `${dimension}: ${name}` : DEPOT_UNNAMED;
      }
      if (t.dimension === 'DEPARTMENT') {
        const code = t.value ? departmentCodes.get(t.value) : undefined;
        return code ? `${dimension}: ${code}` : dimension;
      }
      return t.dimension === 'POSITION' && t.value ? `${dimension}: ${t.value}` : dimension;
    };
    return {
      headers: [
        'Waktu terbit',
        'Judul',
        'Tingkat',
        'Sasaran',
        'Jumlah penerima',
        'Sudah dibaca',
        'Persentase dibaca',
      ],
      rows: rows.map((a) => [
        this.clock(a.publishedAt),
        a.title,
        wordOf(ANNOUNCE_LEVEL_WORD, a.level),
        a.targets.map(target).join(' | '),
        a.audienceSize,
        a._count.reads,
        // Blank rather than 0% when it reached nobody — there is no rate to state.
        a.audienceSize > 0 ? `${Math.round((a._count.reads / a.audienceSize) * 100)}%` : '',
      ]),
    };
  }

  csv(report: ReportData): string {
    return toCsv(report.headers, report.rows);
  }

  /**
   * Today's local calendar date, `YYYY-MM-DD`.
   *
   * C4: this was a third copy of the platform's day boundary — one here, one in
   * attendance.service, one in @hydromart/platform. Every copy is a chance for two screens
   * to disagree about which day a morning belongs to.
   */
  private today(now: Date = new Date()): string {
    return localDayKey(now, this.config.timeZone);
  }

  /** A punch or a publish time as WIB clock text: the columns hold UTC, an export is read in Jakarta. */
  private clock(at: Date | null): string {
    return dateTimeText(at, this.config.timeZone);
  }
}
