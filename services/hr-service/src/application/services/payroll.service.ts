import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AuthenticatedUser,
  ImportSummary,
  Role,
  assertDepotAccess,
  assertFresh,
  depotScopeIds,
  ownerCan,
  localMonthKey,
  runImport,
} from '@hydromart/platform';

import { BonusRule, Employee, Payroll, Prisma } from '../../../prisma/generated/client';
import { HrConfigService } from '../../config/hr-config.service';
import { assertNotSelf } from './assert-not-self';
import { assertOwnersPerson } from './assert-row-depot';
import { AuditService } from './audit.service';
import { DEPOT_DIRECTORY_PORT, DepotDirectoryPort } from '../ports/depot-directory.port';
import { calendarDayWeights, homeDepotOf } from '../../domain/depot-on';
import { redactForLendingDepot } from '../../domain/employee-redaction';
import {
  allocatePayroll,
  reallocationProblems,
  type DepotWeight,
  type ShareCorrection,
} from '../../domain/payroll-allocation';
import { parseWeeklyOffDays, workingDaysInMonth, workingDaysInRange } from '../../domain/calendar';
import {
  parseRaiseLadder,
  tenureMonths,
  tenureRaisePercent,
  tenureYears,
  thrAmount,
} from '../../domain/tenure';
import {
  evalBonusRule,
  BonusContext,
  BonusMetric,
  CompareOp,
  RewardKind,
} from '../../domain/bonus-rules';
import { loanDeductionFor } from '../../domain/loan';
import { rupiah } from '../../domain/rupiah';
import { DayRule, formatMinutes, minuteRate, overtimePay, splitOvertime } from '../../domain/overtime';
import {
  assignmentInForce,
  parseRotationPattern,
  shiftSpanMinutes,
} from '../../domain/shift-rotation';
import {
  Pph21YearToDate,
  StatutoryInput,
  StatutoryRates,
  bpjsEmployeeDeductions,
  bpjsEmployerCosts,
  pph21December,
  pph21Monthly,
  pph21NotWithheld,
  slipPph21Idr,
} from '../../domain/statutory';
import { payrollSlipPdf, type SlipData } from '../../domain/payroll-pdf';
import { DAILY_GALLON_BONUS_LABEL, bonusForDay, parseTiers } from '../../domain/daily-sales-bonus';
import { parseFines, tierOf } from '../../domain/late-fine';
import {
  ATTENDANCE_REPOSITORY,
  AttendanceRepository,
  WorkedMinutesRow,
} from '../ports/attendance.repository';
import { HOLIDAY_REPOSITORY, HolidayRepository } from '../ports/holiday.repository';
import { BONUS_RULE_REPOSITORY, BonusRuleRepository } from '../ports/bonus-rule.repository';
import { LOAN_REPOSITORY, LoanRepository } from '../ports/loan.repository';
import { SALES_PORT, SalesPort } from '../ports/sales.port';
import { NOTIFICATION_PORT, NotificationPort } from '../ports/notification.port';
import {
  BONUS_REPOSITORY,
  BonusRepository,
  DEDUCTION_REPOSITORY,
  DeductionRepository,
} from '../ports/adjustment.repository';
import { ALLOWANCE_REPOSITORY, AllowanceRepository } from '../ports/allowance.repository';
import { SHIFT_REPOSITORY, ShiftRepository } from '../ports/shift.repository';
import {
  DEPOT_ASSIGNMENT_REPOSITORY,
  DepotAssignmentRepository,
} from '../ports/depot-assignment.repository';
import {
  PAYROLL_REPOSITORY,
  PayrollItemInput,
  PayrollEmployerMemo,
  PayrollSnapshot,
  PayrollRepository,
  PayrollShareRow,
  PayrollShareWrite,
  PayrollWithEmployee,
  PayrollWithItems,
} from '../ports/payroll.repository';
import { PAYROLL_STATUS_WORD, wordOf } from '../../domain/report-words';
import { salesWindow } from '../../domain/sales-window';
import { EmployeeService } from './employee.service';

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const MONTH_NAMES = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];

/** "2026-10" -> "Oktober 2026"; anything that is not a period is returned as given. */
function periodLabel(periodMonth: string): string {
  if (!PERIOD_RE.test(periodMonth)) return periodMonth;
  const [y, m] = periodMonth.split('-');
  return `${MONTH_NAMES[Number(m) - 1]} ${y}`;
}
/** getUTCDay: 0 = Sunday. Friday is the one weekday with its own break length (D2). */
const FRIDAY = 5;

/**
 * The rota HR built, reduced to the two numbers payroll reckons with.
 *
 * Resolved once per employee per period, from the assignment in force on the FIRST day of
 * the month: a rota that changes mid-month is rare, and reading the shift tables once per
 * employee instead of once per attended day keeps generation the number of queries it was.
 */
interface Rota {
  /** Weekdays this employee does not work: their rotation's blank days, else the depot's. */
  offWeekdays: ReadonlySet<number>;
  /** How a day that fell on this weekday is reckoned — its shift, net of that day's break. */
  ruleFor(weekday: number, offDay: boolean): DayRule;
  /** One number for the whole period: the divisor behind the overtime minute rate. */
  standardMinutes: number;
}

@Injectable()
export class PayrollService {
  private readonly logger = new Logger(PayrollService.name);

  constructor(
    @Inject(PAYROLL_REPOSITORY) private readonly repo: PayrollRepository,
    @Inject(ATTENDANCE_REPOSITORY) private readonly attendance: AttendanceRepository,
    @Inject(BONUS_REPOSITORY) private readonly bonuses: BonusRepository,
    @Inject(DEDUCTION_REPOSITORY) private readonly deductions: DeductionRepository,
    private readonly employees: EmployeeService,
    private readonly config: HrConfigService,
    @Optional() @Inject(HOLIDAY_REPOSITORY) private readonly holidays?: HolidayRepository,
    @Optional() @Inject(BONUS_RULE_REPOSITORY) private readonly bonusRules?: BonusRuleRepository,
    @Optional() @Inject(LOAN_REPOSITORY) private readonly loans?: LoanRepository,
    @Optional() @Inject(SALES_PORT) private readonly sales?: SalesPort,
    @Optional() @Inject(ALLOWANCE_REPOSITORY) private readonly allowances?: AllowanceRepository,
    @Optional() @Inject(SHIFT_REPOSITORY) private readonly shifts?: ShiftRepository,
    // Last: absent (specs), or with the feature off, a payslip is not split at all.
    @Optional()
    @Inject(DEPOT_ASSIGNMENT_REPOSITORY)
    private readonly depotLedger?: DepotAssignmentRepository,
    @Optional() private readonly audit?: AuditService,
    @Optional() @Inject(DEPOT_DIRECTORY_PORT) private readonly directory?: DepotDirectoryPort,
    @Optional() @Inject(NOTIFICATION_PORT) private readonly notifications?: NotificationPort,
  ) {}

  /**
   * Generate (or re-generate a DRAFT) monthly payroll for one employee. Idempotent per
   * (employee, period): an APPROVED/PAID payroll is locked and re-generation is refused.
   */
  async generate(
    user: AuthenticatedUser,
    employeeId: string,
    periodMonth: string,
    opts: { refreshSnapshot?: boolean } = {},
  ): Promise<PayrollWithItems> {
    if (!PERIOD_RE.test(periodMonth)) {
      throw new BadRequestException('periodMonth harus format YYYY-MM');
    }
    this.assertPeriodClosed(periodMonth);
    const loaded = await this.employees.getById(user, employeeId); // 404 + depot check
    assertOwnersPerson(user, loaded); // a draft HR made for a manager is not the owner's to redo
    /*
     * Every RULE on a payslip - fines, tolerance, tax table, BPJS, THR, holidays, the rota,
     * the tenure raise - belongs to the depot the person BELONGS to, however they were lent
     * out this month. Presenting the home depot as `depotId` to everything below is what
     * makes that true in one place instead of forty. Only with the feature on: switched off,
     * the live depot is used exactly as it always was.
     */
    const split = this.config.depotAssignmentEnabled;
    const current = split ? ({ ...loaded, depotId: homeDepotOf(loaded) } as Employee) : loaded;

    const existing = await this.repo.findByEmployeeAndPeriod(employeeId, periodMonth);
    if (existing && existing.status !== 'DRAFT') {
      throw new ConflictException(
        `Payroll ${periodMonth} sudah ${existing.status}, tidak bisa dibuat ulang`,
      );
    }
    /*
     * HR-06: the wage, jabatan and PTKP are frozen by the first generate. A raise made in
     * October used to flow into a September DRAFT regenerated afterwards. Regenerating now
     * replays what the draft was first priced from; `refreshSnapshot` is HR saying the
     * employee record was corrected and the draft should follow. A draft written before the
     * column existed has none, so it reads live once and is frozen from then on.
     */
    const frozen = opts.refreshSnapshot ? null : ((existing?.snapshot as PayrollSnapshot | null) ?? null);
    const employee: Employee = frozen
      ? ({
          ...current,
          salaryType: frozen.salaryType,
          dailyRate: frozen.dailyRate,
          monthlyRate: frozen.monthlyRate,
          role: frozen.role,
          ptkpStatus: frozen.ptkpStatus,
        } as unknown as Employee)
      : current;
    const snapshot: PayrollSnapshot = frozen ?? {
      salaryType: String(current.salaryType),
      dailyRate: current.dailyRate == null ? null : String(current.dailyRate),
      monthlyRate: current.monthlyRate == null ? null : String(current.monthlyRate),
      role: current.role == null ? null : String(current.role),
      ptkpStatus: current.ptkpStatus == null ? null : String(current.ptkpStatus),
    };

    // D3b — a RESIGNED employee is off the payroll, but only a DATE can say how much of the
    // period they earned, and `employmentWindow` reads nothing but `joinDate`/`exitDate`. A
    // resignation recorded without a date used to pay the full month, every month, forever.
    // User decision 2026-08-14: the status stops the wage — by REFUSING, not by guessing an
    // exit day. Inventing one is the same leak wearing a date. The status alone stays valid
    // on the employee record (it switches the login off); it is payroll that needs the date.
    if (employee.status === 'RESIGNED' && !employee.exitDate) {
      throw new BadRequestException(
        'Karyawan berstatus RESIGNED tanpa tanggal keluar. Isi tanggal keluar (exitDate) ' +
          `dulu sebelum membuat payroll ${periodMonth}.`,
      );
    }

    const { from, to } = this.monthRange(periodMonth);
    // Depot SOP daily gallon bonus. Parsed BEFORE the reads so the cross-service gallon
    // call is only paid for when a ladder is actually configured — an empty ladder (every
    // depot until someone fills it in) must cost nothing and change nothing.
    const gallonTiers = parseTiers(this.config.dailySalesBonusTiers(employee.depotId));
    const wantsDailyBonus = gallonTiers.length > 0 && !!this.sales && !!employee.depotId;

    // Reads that need nothing from each other — attendance, allowances, manual bonuses, the
    // depot's working days, its bonus rules, the per-day attendance rows and the depot's
    // daily gallons — used to be awaited one after another (audit S-21). Payroll generation
    // runs per employee, so this is the run's whole cost multiplied by headcount.
    const [
      { presentDays, lateDays, leaveDays, pendingDays },
      allowanceRows,
      bonusRows,
      rota,
      rules,
      workedDays,
      dailyGallons,
    ] = await Promise.all([
      this.attendance.summary(employeeId, from, to),
      this.allowances ? this.allowances.listActiveForPeriod(employeeId, from, to) : [],
      this.bonuses.listByEmployeePeriod(employeeId, periodMonth),
      this.rotaFor(employee, from),
      this.bonusRules ? this.bonusRules.listActiveForDepot(employee.depotId) : [],
      this.attendance.listWorkedMinutes(employeeId, from, to),
      wantsDailyBonus
        ? // Day KEYS, not Dates: `workDate` is a LOCAL date kept as UTC-midnight and
          // order-service buckets in the same PRICING_TZ. `monthRange` is already
          // UTC-midnight, so slicing the ISO string is the local day.
          this.sales!.depotDailyGallons(employee.depotId!, dayKey(from), dayKey(to))
        : null,
    ]);

    // The daily gallon bonus is earned on the day the depot hit its tier - and a lent employee
    // worked some days at another depot. Those days are judged by THAT depot's gallons (the
    // tiers stay the home depot's), so fetch each other depot they stood in, once.
    const gallonsByDepot = new Map<string, Map<string, number> | null>();
    if (employee.depotId) gallonsByDepot.set(employee.depotId, dailyGallons);
    if (split && wantsDailyBonus) {
      const others = new Set<string>();
      for (const row of workedDays) {
        if (row.depotId && row.depotId !== employee.depotId) others.add(row.depotId);
      }
      for (const depot of others) {
        gallonsByDepot.set(depot, await this.sales!.depotDailyGallons(depot, dayKey(from), dayKey(to)));
      }
    }

    // CA-1-38 — the expected working days are the ones the ROTA expects, so both of these
    // now take the rota's off-weekdays rather than reading the depot CSV a second time.
    const workingDays = this.bonusRules
      ? await this.workingDays(periodMonth, employee.depotId, from, to, rota.offWeekdays)
      : 0;

    // D3 — the slice of the period this person was actually on the payroll for.
    const window = await this.employmentWindow(employee, periodMonth, from, to, rota.offWeekdays);
    if (window.employedDays === 0 && window.periodDays > 0) {
      throw new BadRequestException(
        `Karyawan tidak bekerja pada periode ${periodMonth} (masuk ${dayKey(employee.joinDate)}` +
          `${employee.exitDate ? `, keluar ${dayKey(employee.exitDate)}` : ''})`,
      );
    }

    const items: PayrollItemInput[] = [];

    // BASE
    const base = this.basePay(employee, presentDays, window.fraction);
    items.push({
      kind: 'BASE',
      label: employee.salaryType === 'DAILY' ? `Gaji pokok (${presentDays} hari)` : 'Gaji pokok',
      amount: base,
    });

    // Tenure raise for depot heads (Rule-E): % uplift on base pay by completed years.
    // Driven by the JABATAN, not the employment status — a depot head on probation is
    // still a depot head, and `DEPOT_MANAGER` is no longer an EmploymentStatus at all.
    if (employee.role === 'KEPALA_DEPOT' && base > 0) {
      const ladder = parseRaiseLadder(this.config.tenureRaiseLadder(employee.depotId));
      const years = tenureYears(employee.joinDate, to);
      const pct = tenureRaisePercent(ladder, years);
      if (pct > 0) {
        items.push({
          kind: 'BASE',
          label: `Kenaikan masa kerja (${years} th, +${pct}%)`,
          amount: Math.round((base * pct) / 100),
        });
      }
    }

    // ALLOWANCE lines — fixed recurring pay (transport, meal…), separate from BONUS on the
    // payslip. Added before bonuses so a reader sees fixed pay first, but deliberately NOT
    // part of `BonusContext.basePay` below: a percent-of-salary rule pays on basic pay only.
    if (this.allowances) {
      for (const a of allowanceRows) {
        // D6 — the same window as BASE. A monthly transport allowance paid in full to
        // somebody employed for three days is the identical leak wearing a different label,
        // and it survived the D3 fix on its own until this line changed too.
        items.push({
          kind: 'ALLOWANCE',
          label: a.note ?? `Tunjangan ${a.type}`,
          amount: Math.round(rupiah(a.amount) * window.fraction),
          sourceRef: a.id,
        });
      }
    }

    // CA-1-45 — THR, PP 36/2021 pasal 9: 12 bulan ke atas = 1 bulan upah, 1–12 bulan =
    // prorata masa kerja / 12, di bawah 1 bulan = tidak dapat.
    //
    // Paid off the CONTRACTED wage, never off `base`: `base` is already prorated by this
    // month's employment window and, for DAILY staff, by the days they actually turned up
    // — PP 36/2021 pays a month of pay, not a share of the month worked. A DAILY employee's
    // "one month's wage" is their daily rate over the month's working days, which is the
    // same `periodDays` the window already counted (calendar days − rota off days −
    // holidays), so the two definitions of "a month" on this payslip cannot drift apart.
    //
    // BONUS, like every other bonus here: it stays out of `gross` and therefore out of the BPJS
    // base. Since HR-7 it is part of the PPh 21 base: see the statutory block below.
    //
    // `thrPeriodMonth` is the payslip PERIOD, and `assertPeriodClosed` above refuses a
    // period that has not ended — so the month named there is the one BEFORE hari raya if
    // PP 36/2021's H-7 deadline is to be met. Named in the setting's own unit text too.
    if (periodMonth === this.config.thrPeriodMonth(employee.depotId)) {
      // One call covers both: `basePay` reads `presentDays` for DAILY and ignores it for
      // MONTHLY, and the default fraction of 1 is what "undiminished by the window" means.
      // HR-07 (owner decision 2026-11-09): PP 36/2021's "upah satu bulan" is base PLUS the fixed
      // allowances, so the recurring ones count - at their full monthly amount, not prorated by
      // this month's window, for the same reason base is not.
      const fixedAllowances = this.allowances
        ? allowanceRows.reduce((sum, a) => sum + rupiah(a.amount), 0)
        : 0;
      const monthWage = this.basePay(employee, window.periodDays) + fixedAllowances;
      const months = tenureMonths(employee.joinDate, to);
      const thr = thrAmount(monthWage, months);
      if (thr > 0) {
        items.push({ kind: 'BONUS', label: `THR (masa kerja ${months} bulan)`, amount: thr });
      }
    }

    // BONUS lines — manual rows first, then configurable auto-rules.
    for (const b of bonusRows) {
      items.push({
        kind: 'BONUS',
        label: b.note ?? `Bonus ${b.type}`,
        amount: rupiah(b.amount),
        sourceRef: b.id,
      });
    }

    // Auto-bonus rules (Rule-F): base pay = BASE items so far (incl. tenure raise).
    if (this.bonusRules) {
      // Only pay the cross-service sales call when a SALES rule actually needs it.
      const needsSales = rules.some((r) => r.metric === 'SALES_TOTAL');
      const sales = salesWindow(periodMonth);
      // No home depot ⇒ no depot sales to attribute. null (not 0) so a SALES rule is
      // SKIPPED rather than evaluated as a miss — see evalBonusRule.
      let salesTotal: number | null = null;
      if (needsSales && this.sales && employee.depotId) {
        salesTotal = await this.sales.depotSales(employee.depotId, sales.from, sales.to);
        // HR-4: with a depot to read, null is a failed read (a month with no sales answers 0). The
        // slip locks once approved, so a bonus the rule would have paid is not skipped in silence.
        if (salesTotal === null) throw this.salesUnreadable(periodMonth);
      }
      const ctx: BonusContext = {
        presentDays,
        workingDays,
        lateDays,
        isDepotManager: employee.role === 'KEPALA_DEPOT',
        salesTotal,
        basePay: sum(items, 'BASE'),
      };
      for (const r of rules) {
        const amount = evalBonusRule(
          {
            metric: r.metric as BonusMetric,
            op: r.op as CompareOp,
            threshold: Number(r.threshold),
            rewardKind: r.rewardKind as RewardKind,
            rewardValue: Number(r.rewardValue),
            maxIdr: r.maxIdr == null ? null : Number(r.maxIdr),
          },
          ctx,
        );
        if (amount > 0) items.push({ kind: 'BONUS', label: r.name, amount, sourceRef: r.id });
      }
    }

    // Depot SOP: daily gallon-target bonus, paid IN FULL to each attending staff member for
    // every day the depot hit a tier. Gallons that could not be read are never a fabricated
    // zero-day, and (HR-4) never a slip written without the bonus either: see below.
    const dailyGallonDirect = new Map<string, number>();
    if (wantsDailyBonus) {
      let total = 0;
      let days = 0;
      for (const row of workedDays) {
        const depot = (split ? row.depotId : null) ?? employee.depotId ?? '';
        const gallons = gallonsByDepot.get(depot);
        // HR-4: that depot's gallons are unknown (a day with no sales is an empty map, not null),
        // so this day's bonus cannot be judged. The slip locks once approved: refuse it instead.
        if (!gallons) throw this.salesUnreadable(periodMonth);
        const amount = bonusForDay(gallonTiers, gallons.get(dayKey(row.workDate)) ?? 0);
        if (amount > 0) {
          total += amount;
          days++;
          dailyGallonDirect.set(depot, (dailyGallonDirect.get(depot) ?? 0) + amount);
        }
      }
      if (total > 0) {
        items.push({ kind: 'BONUS', label: `${DAILY_GALLON_BONUS_LABEL} (${days} hari)`, amount: total });
      }
    }

    // Overtime (M24-17). A weekly-off day and a national holiday are the same thing to
    // payroll — neither was an expected working day — so both are paid at the off-day
    // multiplier and every worked minute on them counts, not just the excess.
    const overtime = await this.overtimeBonus(employee, periodMonth, from, to, workedDays, rota);
    if (overtime) items.push(overtime);

    // DEDUCTION lines: lateness + absence, then manual rows.
    //
    // Days nobody showed up for, measured against the days they were EMPLOYED — never the
    // whole month. Computed once here because BOTH fine branches below need it and they used
    // to answer it differently: the flat branch was fixed for the D3 knock-on (a 25th-of-the
    // month joiner fined for the first 24 days) while the tiered branch still counted the
    // month, so the same joiner was charged Rp 400.000 the moment a depot configured
    // `lateFineCsv`. One expression, two consumers, no way for them to drift again.
    //
    // D2: absence is derived by SUBTRACTION, so a status left out of the subtrahend becomes a
    // no-show and is fined. PENDING is a day somebody DID punch for — offline and synced too
    // late to trust the clock, or outside every geofence — and it counts as nothing until HR
    // judges it. Fining it charged an honest employee for HR's backlog.
    const autoAbsentDays = Math.max(
      0,
      window.employedDays - presentDays - leaveDays - pendingDays,
    );
    const isDepotManager = employee.role === 'KEPALA_DEPOT';
    const fines = parseFines(this.config.lateFineCsv(isDepotManager, employee.depotId));
    if (fines) {
      // Depot SOP §2: three steps by minutes late, at the rate for this jabatan.
      //
      // D8, answered by HR 2026-08-13: a day past `absentAfterMinutes` is fined as "tidak
      // absen" and the wage is still paid IN FULL, and it still counts toward the daily
      // gallon-target bonus. They were here and they worked; the lateness is what is punished,
      // not the day's earnings. Deliberate — do not "fix" it into a lost day or a lost bonus.
      const counts = { T1: 0, T2: 0, ABSENT: 0 };
      const tier2After = this.config.lateTier2AfterMinutes(employee.depotId);
      const absentAfter = this.config.absentAfterMinutes(employee.depotId);
      for (const row of workedDays) {
        const tier = tierOf(row.lateMinutes, tier2After, absentAfter);
        if (tier !== 'NONE') counts[tier]++;
      }
      // A day nobody showed up for and a day someone showed up hours late are the same
      // thing to the SOP — one "tidak absen" fine each. They cannot overlap: an ABSENT-by-
      // lateness day HAS an attendance row, so it is not counted in `autoAbsentDays`.
      //
      // Deliberately NOT gated on MONTHLY the way the flat branch below is: under the flat
      // rule daily-rate depot staff escaped the missed-day fine entirely, and the SOP fine is
      // a sanction rather than a wage adjustment. Pinned by "fines a DAILY employee for
      // calendar days nobody turned up for" in payroll.service.spec.ts.
      counts.ABSENT += autoAbsentDays;
      const lines: [keyof typeof counts, number, string][] = [
        ['T1', fines.tier1, 'Denda telat 1'],
        ['T2', fines.tier2, 'Denda telat 2'],
        ['ABSENT', fines.absent, 'Denda tidak absen'],
      ];
      for (const [key, rate, label] of lines) {
        const days = counts[key];
        if (days > 0 && rate > 0) {
          items.push({ kind: 'DEDUCTION', label: `${label} (${days} hari)`, amount: days * rate });
        }
      }
    } else {
      // No tiered fine configured: the flat rate, exactly as before.
      const lateRate = this.config.lateDeductionAmount(employee.depotId);
      if (lateDays > 0 && lateRate > 0) {
        items.push({
          kind: 'DEDUCTION',
          label: `Potongan terlambat (${lateDays} hari)`,
          amount: lateDays * lateRate,
        });
      }
      // Auto-absence: for MONTHLY (fixed-salary) staff, deduct for expected-but-absent working
      // days. DAILY staff already earn nothing for a missing day, so no extra deduction there.
      if (employee.salaryType === 'MONTHLY') {
        const absenceRate = this.config.absenceDeductionAmount(employee.depotId);
        if (autoAbsentDays > 0 && absenceRate > 0) {
          items.push({
            kind: 'DEDUCTION',
            label: `Potongan absen (${autoAbsentDays} hari)`,
            amount: autoAbsentDays * absenceRate,
          });
        }
      }
    }

    const deductionRows = await this.deductions.listByEmployeePeriod(employeeId, periodMonth);
    for (const d of deductionRows) {
      items.push({
        kind: 'DEDUCTION',
        label: d.note ?? `Potongan ${d.type}`,
        amount: rupiah(d.amount),
        sourceRef: d.id,
      });
    }

    // Auto loan/kasbon installment (Rule-G): pure per-period deduction, idempotent on
    // re-generate. Kept in `loanLines` because these are the only deferrable deductions —
    // when the month cannot pay for everything, they are what gives way (D4).
    const loanLines: PayrollItemInput[] = [];
    if (this.loans) {
      const activeLoans = await this.loans.listActiveByEmployee(employeeId);
      // What the approved slips of every OTHER period really took, so a period that could only
      // pay part of an installment leaves the rest owed instead of forgiven.
      // HR-9: later periods count too, not only earlier ones. A slip generated after its
      // neighbour was approved is short by exactly what the neighbour took, so the pair of
      // slips near a loan's tail converges whichever is approved first (see assertLoanLinesFit).
      const repaid = await this.repo.deductedBySourceRefElsewhere(
        employeeId,
        periodMonth,
        activeLoans.map((l) => l.id),
      );
      for (const loan of activeLoans) {
        const amount = loanDeductionFor(
          {
            principal: Number(loan.principal),
            installmentAmount: Number(loan.installmentAmount),
            startPeriod: loan.startPeriod,
          },
          periodMonth,
          repaid.get(loan.id) ?? 0,
        );
        if (amount > 0) {
          const line: PayrollItemInput = {
            kind: 'DEDUCTION',
            label: loan.note ? `Cicilan: ${loan.note}` : 'Cicilan pinjaman',
            amount,
            sourceRef: loan.id,
          };
          items.push(line);
          loanLines.push(line);
        }
      }
    }

    // Allowances are fixed pay, so they belong in gross next to BASE rather than in the
    // variable bonus total. The payslip still separates them: every item carries its kind.
    const gross = sum(items, 'BASE') + sum(items, 'ALLOWANCE');
    // Every BONUS line is in by here (THR, manual and rule bonuses, the gallon bonus, overtime) and
    // the statutory lines below are all DEDUCTIONs, so this is the slip's whole bonus.
    const totalBonus = sum(items, 'BONUS');

    // Statutory deductions (Q-13): BPJS employee shares, then PPh 21 on what is left.
    // Added LAST, and computed on gross rather than on the running total, because that is
    // the regulated base — a lateness deduction does not reduce the wage the tax is reckoned
    // on. BPJS is reckoned on `gross` (base + allowances) alone: its base is the fixed wage.
    // Every rate is configuration; see domain/statutory.ts for what is and is not modelled.
    const statutoryInput = {
      grossIdr: gross,
      ptkpStatus: employee.ptkpStatus,
      // No NPWP on file is the surcharge case, and a blank string is no NPWP.
      hasNpwp: !!employee.npwp?.trim(),
      // A BPJS number on file IS the enrolment record — see domain/statutory.ts for
      // why an unenrolled employee must not be deducted for.
      enrolledHealth: !!employee.bpjsKes?.trim(),
      enrolledEmployment: !!employee.bpjsTk?.trim(),
    };
    /*
     * HR-7 (owner decision): PPh 21 is reckoned on the month's WHOLE gross. Under PP 58/2023 and
     * PMK 168/2023 irregular income (overtime, bonus, THR, the sales and gallon bonuses) is part of the
     * month's gross when it is received, so every BONUS line is handed to the tax as `irregularIdr`:
     * TER reads its rate off base + allowances + bonus, the annualised estimate taxes the bonus once
     * (never times twelve), and December's reconciliation accumulates the same whole gross
     * (`pph21YearToDate`). Bonuses used to be left out and "taxed through the annual filing", which
     * withheld nothing on them in the month they were paid. Only the tax base moves: BPJS above and the
     * employer memo below stay on the fixed wage.
     */
    const taxInput = { ...statutoryInput, irregularIdr: totalBonus };
    const rates = this.config.statutoryRates(employee.depotId);
    const bpjsLines = bpjsEmployeeDeductions(statutoryInput, rates);
    for (const line of bpjsLines) {
      items.push({ kind: 'DEDUCTION', label: line.label, amount: line.amountIdr, code: 'BPJS' });
    }
    const bpjsTotal = bpjsLines.reduce((sum, line) => sum + line.amountIdr, 0);
    // HD-6 A7: the employer's half, on THIS depot's own rates, stored with the slip so the
    // labour-cost report reads what the slip was priced with instead of re-pricing it later.
    const employerMemo: PayrollEmployerMemo = {
      ratesDepotId: employee.depotId ?? null,
      lines: bpjsEmployerCosts(statutoryInput, {
        ...rates,
        ...this.config.employerRates(employee.depotId),
      }),
    };

    // December is the month that makes the other eleven honest: the year's actual
    // liability, minus everything already withheld. Every other month is an estimate
    // against a year that has not happened yet.
    const tax = periodMonth.endsWith('-12')
      ? await this.decemberPph21(employee, taxInput, bpjsTotal, rates, periodMonth)
      : pph21Monthly(taxInput, bpjsTotal, rates, this.config.pph21TerTable(employee.depotId))
          .monthlyIdr;
    if (tax > 0) items.push({ kind: 'DEDUCTION', label: 'PPh 21', amount: tax, code: 'PPH21' });

    // D4: nobody may be handed a bill by their employer. Loan installments give way first
    // and keep being owed (the ledger above is what makes that real); anything still over —
    // fines, statutory withholding — stays printed at full value and the net is floored, so
    // the slip shows what was assessed and the payment shows what could be taken.
    const netBeforeFloor = deferLoanInstallments(
      items,
      loanLines,
      gross + totalBonus - sum(items, 'DEDUCTION'),
    );
    const totalDeduction = sum(items, 'DEDUCTION');
    const net = Math.max(0, netBeforeFloor);
    const shares = split
      ? await this.sharesFor(loaded, {
          gross,
          totalBonus,
          totalDeduction,
          net,
          from,
          to,
          workedDays,
          bonusDirect: [...dailyGallonDirect].map(([depotId, amount]) => ({ depotId, amount })),
        })
      : // Switched off since this draft was first written: drop the split it still carries.
        existing
        ? []
        : undefined;
    const write = {
      employeeId,
      periodMonth,
      gross,
      totalBonus,
      totalDeduction,
      net,
      presentDays,
      createdBy: user.sub,
      items,
      snapshot,
      employerMemo,
      ...(shares !== undefined ? { shares } : {}),
    };
    return existing ? this.repo.regenerate(existing.id, write) : this.repo.create(write);
  }

  /**
   * HR-4: the order figures a slip needs could not be read. Nothing has been written, and the
   * batch reports it by name like any other failure, so the person knows to generate again.
   */
  private salesUnreadable(periodMonth: string): ServiceUnavailableException {
    return new ServiceUnavailableException(
      `Data pesanan depot belum bisa dibaca, jadi slip ${periodMonth} belum dibuat. Buat ulang beberapa saat lagi.`,
    );
  }

  /**
   * Which depot owes which part of this payslip.
   *
   * Weights are integers and never normalised to the month length: calendar days from the
   * ledger for a MONTHLY wage (the pay is for the month, wherever they stood), days actually
   * worked per depot for a DAILY one. No weight at all means everything stays with the home
   * depot - there is no division by zero to guard, the allocator has none.
   *
   * A slip must never fail to generate because it could not be split: on any error it falls
   * back to the home depot owning all of it and says so loudly, which HQ can correct.
   */
  private async sharesFor(
    employee: Employee,
    t: {
      gross: number;
      totalBonus: number;
      totalDeduction: number;
      net: number;
      from: Date;
      to: Date;
      workedDays: { depotId?: string | null }[];
      bonusDirect: { depotId: string; amount: number }[];
    },
  ): Promise<PayrollShareWrite[]> {
    const home = homeDepotOf(employee);
    if (!home) return [];
    const base = { homeDepotId: home, gross: t.gross, totalBonus: t.totalBonus, totalDeduction: t.totalDeduction, net: t.net };
    try {
      let weights: DepotWeight[] = [];
      if (employee.salaryType === 'DAILY') {
        const days = new Map<string, number>();
        for (const row of t.workedDays) {
          const depot = row.depotId ?? home;
          days.set(depot, (days.get(depot) ?? 0) + 1);
        }
        weights = [...days].map(([depotId, weight]) => ({ depotId, weight }));
      } else if (this.depotLedger) {
        const moves = await this.depotLedger.timelineFor(employee.id);
        const calendar = calendarDayWeights(
          { homeDepotId: employee.homeDepotId, depotId: employee.depotId },
          moves,
          {
            from: dayKey(t.from),
            to: dayKey(t.to),
            windowFrom: dayKey(employee.joinDate),
            windowTo: employee.exitDate ? dayKey(employee.exitDate) : null,
          },
        );
        weights = [...calendar].map(([depotId, weight]) => ({ depotId, weight }));
      }
      return allocatePayroll({ ...base, grossWeights: weights, bonusDirect: t.bonusDirect });
    } catch (err) {
      this.logger.error(
        `payroll split failed for ${employee.id}; the home depot carries the whole slip: ${String(err)}`,
      );
      return allocatePayroll({ ...base, grossWeights: [] });
    }
  }

  /**
   * Closed payslips from before the app, loaded as history (PAID).
   *
   * Never the current or a future month: those are computed, not typed. A slip that already
   * exists for the (employee, month) is skipped - history never overwrites a computed slip.
   * The totals must add up (`net = gross + bonus - deduction`), checked per row, and the slip
   * carries three plain lines so it reads like any other. It has NO per-depot split: it
   * predates the split, and reports fall back to the person's own depot for it.
   */
  async importHistory(
    user: AuthenticatedUser,
    rows: {
      employeeCode: string;
      periodMonth: string;
      gross: number;
      totalBonus?: number;
      totalDeduction?: number;
      net?: number;
      presentDays?: number;
    }[],
  ): Promise<ImportSummary> {
    const thisMonth = localMonthKey(new Date(), this.config.timeZone);
    return runImport(rows, async (row) => {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(row.periodMonth)) {
        throw new Error('periodMonth harus format YYYY-MM');
      }
      if (row.periodMonth >= thisMonth) {
        throw new Error('Hanya bulan yang sudah lewat yang bisa diimpor sebagai riwayat');
      }
      const bonus = row.totalBonus ?? 0;
      const deduction = row.totalDeduction ?? 0;
      const net = row.gross + bonus - deduction;
      if (row.net !== undefined && row.net !== net) {
        throw new Error(`net ${row.net} tidak sama dengan gross + bonus - potongan (${net})`);
      }
      const employee = await this.employees.getByCode(user, row.employeeCode); // depot gate
      // HR-1: a slip typed in for the caller's own pay is written, approved and paid in one go.
      assertNotSelf(user, employee, undefined, 'mengimpor riwayat gaji');
      if (await this.repo.findByEmployeeAndPeriod(employee.id, row.periodMonth)) {
        return { status: 'skipped', message: 'Slip bulan itu sudah ada' };
      }
      const items: PayrollItemInput[] = [
        { kind: 'BASE', label: 'Gaji (riwayat impor)', amount: row.gross },
        ...(bonus > 0 ? [{ kind: 'BONUS' as const, label: 'Bonus (riwayat impor)', amount: bonus }] : []),
        ...(deduction > 0
          ? [{ kind: 'DEDUCTION' as const, label: 'Potongan (riwayat impor)', amount: deduction }]
          : []),
      ];
      // With the split on, a slip carries its parts. History has exactly one: the depot the
      // person belongs to carries all of it (we do not know where they stood that month).
      const home = this.config.depotAssignmentEnabled ? homeDepotOf(employee) : null;
      const draft = await this.repo.create({
        employeeId: employee.id,
        periodMonth: row.periodMonth,
        gross: row.gross,
        totalBonus: bonus,
        totalDeduction: deduction,
        net,
        presentDays: row.presentDays ?? 0,
        createdBy: user.sub,
        items,
        ...(home
          ? { shares: [{ depotId: home, days: row.presentDays ?? 0, gross: row.gross, bonus, deduction, shortfall: 0, net }] }
          : {}),
      });
      const approved = await this.repo.setStatus(draft.id, 'DRAFT', 'APPROVED', {
        approvedBy: user.sub,
        approvedAt: new Date(),
      });
      await this.repo.setStatus(approved.id, 'APPROVED', 'PAID', { paidAt: new Date() });
      return { status: 'created', id: draft.id };
    });
  }

  /**
   * Recompute a DRAFT slip - lines AND per-depot split - from today's ledger, attendance and
   * rules. What to press after a backdated assignment or a corrected attendance day. An
   * approved slip is not touched: that goes through the audited HQ reallocation instead.
   */
  async regenerate(user: AuthenticatedUser, id: string): Promise<PayrollWithItems> {
    const payroll = await this.load(user, id, { forWrite: true });
    if (payroll.status !== 'DRAFT') {
      throw new ConflictException(
        `Hanya payroll DRAFT yang bisa dihitung ulang (saat ini ${payroll.status})`,
      );
    }
    return this.generate(user, payroll.employeeId, payroll.periodMonth);
  }

  /**
   * `seenUpdatedAt` is the slip's `updatedAt` as the approver's screen showed it (HR-3). A slip
   * that was regenerated since is refused with a 409: STALE_WRITE from the check below, or the
   * write's own conflict when the regenerate lands between that check and the write.
   */
  async approve(
    user: AuthenticatedUser,
    id: string,
    seenUpdatedAt: string,
  ): Promise<PayrollWithItems> {
    const payroll = await this.load(user, id, { forWrite: true });
    if (payroll.status !== 'DRAFT') {
      throw new ConflictException(
        `Hanya payroll DRAFT yang bisa disetujui (saat ini ${payroll.status})`,
      );
    }
    // HR-1: nobody approves the slip that pays them, whatever their role: the exemption below is
    // for the person who generated the slip, never for the person it pays.
    await this.assertNotOwnSlip(user, payroll.employeeId, 'menyetujui slip gaji');
    /*
     * Owner decision 2026-10-14: whoever generated a slip does not also sign it off. A
     * SUPER_ADMIN is the one exception, so a one-person HR desk is never locked out of its
     * own payroll. Slips with no recorded creator (imports, older rows) are not blocked.
     * So is a franchise owner, for the people of a depot they own (owner, 2026-12-29): `load` has
     * already refused them anybody else's slip.
     */
    if (
      payroll.createdBy &&
      payroll.createdBy === user.sub &&
      user.role !== 'SUPER_ADMIN' &&
      !ownerCan(user, 'ownerStaff')
    ) {
      throw new ForbiddenException(
        'Slip ini dibuat oleh akun Anda sendiri; persetujuan harus dari orang lain (atau Super Admin).',
      );
    }
    // HR-3: an approval is of the numbers the approver saw. Fails closed when the version is missing.
    assertFresh(payroll.updatedAt, seenUpdatedAt);
    /*
     * A slip is approved against the split it was GENERATED with. Backdate a loan into the month
     * (or let a late sweep apply one) after generating, and that split no longer matches the
     * ledger - approving it would lock the wrong depot costs in, and from there only the audited
     * HQ reallocation can move them. Make the person look at it once: regenerate, then approve.
     */
    if (this.config.depotAssignmentEnabled && this.depotLedger?.movedSince) {
      const [y, m] = payroll.periodMonth.split('-').map(Number);
      const monthEnd = new Date(Date.UTC(y as number, m as number, 0));
      if (await this.depotLedger.movedSince(payroll.employeeId, payroll.updatedAt, monthEnd)) {
        throw new ConflictException(
          'Penugasan depot karyawan ini berubah setelah slip dihitung. Hitung ulang slip dulu, lalu setujui.',
        );
      }
    }
    // HR-9: the kasbon check and the write take turns per employee (see assertLoanLinesFit).
    return this.repo.approveUnderLock(
      id,
      payroll.employeeId,
      { approvedBy: user.sub, approvedAt: new Date() },
      new Date(seenUpdatedAt),
      () => this.assertLoanLinesFit(payroll),
    );
  }

  /**
   * HR-9: every kasbon instalment on this slip must still fit what its loan has left once the
   * OTHER periods' approved slips are counted.
   *
   * The instalment was priced at generate time. Two DRAFT slips of consecutive periods near a
   * loan's tail were each priced against the same untouched balance, so the first approval
   * takes its share and the second would collect past the principal. The second is refused
   * here; regenerating it now sees the first and comes out short by exactly that, so the pair
   * ends at the principal whichever is approved first.
   *
   * Runs inside `approveUnderLock`, under a per-employee lock held until the approval commits:
   * two approvals of different months of one employee landing in the same instant used to both
   * read the balance before either wrote, and both passed.
   */
  private async assertLoanLinesFit(payroll: PayrollWithItems): Promise<void> {
    if (!this.loans) return;
    const taking = new Map<string, number>();
    for (const item of payroll.items) {
      if (item.kind === 'DEDUCTION' && item.sourceRef) {
        taking.set(item.sourceRef, (taking.get(item.sourceRef) ?? 0) + rupiah(item.amount));
      }
    }
    // A slip with no deduction that points anywhere (the usual one) never asks about loans.
    if (taking.size === 0) return;
    // A manual deduction carries its own id as sourceRef, so only an id that is one of this
    // employee's loans is a kasbon line. Inactive loans count: a loan switched off after the
    // slip was generated still has its line on the slip.
    const lines = (await this.loans.listByEmployee(payroll.employeeId)).flatMap((loan) => {
      const take = taking.get(loan.id);
      return take === undefined ? [] : [{ loan, take }];
    });
    if (lines.length === 0) return;
    const collected = await this.repo.deductedBySourceRefElsewhere(
      payroll.employeeId,
      payroll.periodMonth,
      lines.map(({ loan }) => loan.id),
    );
    for (const { loan, take } of lines) {
      // `rupiah`, like the instalment itself: loanDeductionFor rounds the final stub, so a
      // fractional principal must be compared rounded too or the slip could never pass.
      if ((collected.get(loan.id) ?? 0) + take > rupiah(loan.principal)) {
        throw new ConflictException(
          'Cicilan kasbon di slip ini melebihi sisa kasbon karena slip lain sudah disetujui. Buat ulang slip ini, lalu setujui.',
        );
      }
    }
  }

  /**
   * Take an APPROVED slip back to DRAFT so it can be regenerated and approved again.
   *
   * Owner decision 2026-10-14: SUPER_ADMIN only, a written reason, and never once PAID —
   * paid money has left, and the way to correct that is a following period's adjustment.
   * The approver stamp is cleared so the next approval reads as a fresh decision.
   */
  async unapprove(user: AuthenticatedUser, id: string, reason: string): Promise<PayrollWithItems> {
    if (user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Hanya Super Admin yang bisa membatalkan persetujuan payroll.');
    }
    const why = reason.trim();
    if (!why) throw new BadRequestException('Alasan wajib diisi.');
    const payroll = await this.load(user, id, { forWrite: true });
    if (payroll.status !== 'APPROVED') {
      throw new ConflictException(
        `Hanya payroll APPROVED yang bisa dibatalkan persetujuannya (saat ini ${payroll.status})`,
      );
    }
    const draft = await this.repo.setStatus(id, 'APPROVED', 'DRAFT', {
      approvedBy: null,
      approvedAt: null,
    });
    await this.audit?.record({
      actorId: user.sub,
      action: 'PAYROLL_UNAPPROVE',
      entity: 'payroll',
      entityId: id,
      before: { status: 'APPROVED', approvedBy: payroll.approvedBy ?? null },
      after: { status: 'DRAFT', reason: why },
      ip: null,
    });
    return draft;
  }

  async markPaid(user: AuthenticatedUser, id: string): Promise<PayrollWithItems> {
    const payroll = await this.load(user, id, { forWrite: true });
    if (payroll.status !== 'APPROVED') {
      throw new ConflictException(
        `Hanya payroll APPROVED yang bisa dibayar (saat ini ${payroll.status})`,
      );
    }
    // HR-1: nobody marks their own slip paid, whatever their role.
    await this.assertNotOwnSlip(user, payroll.employeeId, 'menandai lunas slip gaji');
    const paid = await this.repo.setStatus(id, payroll.status, 'PAID', { paidAt: new Date() });
    await this.notifyPayslipReady(paid);
    return paid;
  }

  /** HR-1: the person a slip pays may not move it forward, so the owner is read and compared. */
  private async assertNotOwnSlip(
    user: AuthenticatedUser,
    employeeId: string,
    action: string,
  ): Promise<void> {
    assertNotSelf(user, await this.ownerOf(user, employeeId), undefined, action);
  }

  /**
   * Tell the employee their slip is final. Sent at PAID rather than APPROVED: an approved
   * slip can still be sent back to DRAFT (`unapprove`), and "your payslip is ready" followed
   * by a retraction is worse than a message a day later. Fail-soft - the money has moved.
   */
  private async notifyPayslipReady(payroll: { id: string; employeeId: string; periodMonth: string }): Promise<void> {
    if (!this.notifications) return;
    try {
      const employee = await this.employees.findByIdInternal(payroll.employeeId);
      if (!employee?.authSubjectId) return;
      await this.notifications.notify(
        'PAYSLIP_READY',
        employee.phone,
        // Flow 6a: payrollId opens the slip itself rather than the list of slips.
        { name: employee.fullName, period: periodLabel(payroll.periodMonth), payrollId: payroll.id },
        employee.authSubjectId,
      );
    } catch (e) {
      this.logger.warn(`Payslip notice for ${payroll.employeeId} failed: ${(e as Error).message}`);
    }
  }

  /**
   * HQ corrects who carries what on a slip whose split is wrong (a transfer entered late, a
   * loan nobody recorded). DRAFT and APPROVED only - PAID is history - and the slip's own
   * totals never change: only the division between depots does. The change is written to
   * the audit log with the old and the new split and the reason.
   */
  async reallocate(
    user: AuthenticatedUser,
    id: string,
    input: { reason: string; shares: ShareCorrection[] },
  ): Promise<PayrollShareRow[]> {
    if (!this.config.depotAssignmentEnabled || !this.repo.replaceShares || !this.repo.findShares) {
      throw new ConflictException('Pembagian per depot belum diaktifkan.');
    }
    // The split names other depots too, and an owner may not put a wage on somebody else's.
    if (user.role === Role.FRANCHISE_OWNER) {
      throw new ForbiddenException('Pembagian upah antar depot diatur kantor pusat.');
    }
    const payroll = await this.load(user, id, { forWrite: true });
    if (payroll.status === 'PAID') {
      throw new ConflictException('Payroll yang sudah dibayar tidak bisa dialokasikan ulang.');
    }
    const reason = input.reason.trim();
    if (!reason) throw new BadRequestException('Alasan wajib diisi.');
    const problems = reallocationProblems(
      {
        gross: Number(payroll.gross),
        totalBonus: Number(payroll.totalBonus),
        totalDeduction: Number(payroll.totalDeduction),
      },
      input.shares,
    );
    if (problems.length > 0) throw new BadRequestException(problems);
    const before = await this.repo.findShares(id);
    const after = await this.repo.replaceShares(
      id,
      input.shares.map((s) => ({ ...s, net: s.gross + s.bonus - s.deduction })),
      ['DRAFT', 'APPROVED'],
    );
    await this.audit?.record({
      actorId: user.sub,
      action: 'PAYROLL_REALLOCATE',
      entity: 'payroll',
      entityId: id,
      before: { shares: before },
      after: { shares: after, reason },
      ip: null,
    });
    return after;
  }

  async getById(user: AuthenticatedUser, id: string): Promise<PayrollWithEmployee> {
    const payroll = await this.load(user, id);
    // PG-01: `load` already reads the owning employee for the depot check and used to throw
    // the answer away, leaving a slip that named nobody.
    const employee = await this.ownerOf(user, payroll.employeeId);
    /*
     * CA-1-42 — how many of this period's days HR has still not decided.
     *
     * Owner decision 2026-09-04: pay on time and correct next month. So this does NOT block
     * approval; it makes the thing that is about to be locked visible to whoever locks it.
     *
     * The days matter differently for the two salary types, which is why the number is
     * worth showing rather than assuming: a PENDING day escapes the absence deduction for a
     * MONTHLY employee, and is simply NOT PAID for a DAILY one (`basePay` counts presentDays,
     * and PENDING is neither PRESENT nor LATE).
     *
     * Read LIVE rather than stored: it answers "how many are undecided right now", which is
     * the question at the moment of approval, and it falls to zero on its own as HR works
     * through them.
     */
    const { from, to } = this.monthRange(payroll.periodMonth);
    const { pendingDays } = await this.attendance.summary(payroll.employeeId, from, to);
    // The home depot and head office also see HOW the slip is split; a borrowing depot's
    // copy is already its own share, so it is told nothing about the rest.
    const shares =
      this.config.depotAssignmentEnabled && this.reachesHome(user, employee)
        ? ((await this.repo.findShares?.(payroll.id)) ?? [])
        : [];
    // HR-05: only a DRAFT December can still be corrected, so only it is told.
    const unapprovedEarlierMonths =
      payroll.status === 'DRAFT' && payroll.periodMonth.endsWith('-12')
        ? ((
            await this.repo.pph21YearToDate(
              payroll.employeeId,
              Number(payroll.periodMonth.slice(0, 4)),
              payroll.periodMonth,
            )
          ).unapprovedMonths ?? 0)
        : 0;
    // HR-11: judged on what the slip was PRICED from (its frozen snapshot, HR-06), falling back
    // to the employee for a draft that predates the snapshot.
    const snap = payroll.snapshot as PayrollSnapshot | null;
    const pricedPtkp = snap ? snap.ptkpStatus : employee.ptkpStatus;
    return {
      ...payroll,
      employeeName: employee.fullName ?? null,
      pendingDays,
      ...PayrollService.notWithheldField(payroll),
      ...(unapprovedEarlierMonths > 0 ? { unapprovedEarlierMonths } : {}),
      ...(payroll.status === 'DRAFT' && !pricedPtkp ? { ptkpMissing: true as const } : {}),
      ...(shares.length > 0 ? { shares } : {}),
    };
  }

  /**
   * The caller's OWN payroll, by id.
   *
   * `getById` above is `hrView`-gated, which no ordinary employee has — so an employee
   * could list their payslips and then not open one. This is the read that lets them,
   * and it is scoped by ownership rather than by depot.
   *
   * A payroll belonging to somebody else 404s, not 403: a colleague's payroll id is not
   * something an employee should be able to confirm the existence of.
   */
  async getSelfById(
    user: AuthenticatedUser,
    id: string,
  ): Promise<PayrollWithItems & { pph21NotWithheld?: number }> {
    const { payroll } = await this.loadSelf(user, id);
    return { ...payroll, ...PayrollService.notWithheldField(payroll) };
  }

  /**
   * HR-7: the PPh 21 this slip assessed that its pay could not carry, as the detail reads carry
   * it: present only when above 0, the same figure December's reconciliation leaves uncounted.
   */
  private static notWithheldField(payroll: PayrollWithItems): { pph21NotWithheld?: number } {
    const amount = PayrollService.notWithheldOf(payroll);
    return amount > 0 ? { pph21NotWithheld: amount } : {};
  }

  private static notWithheldOf(payroll: PayrollWithItems): number {
    return pph21NotWithheld(
      {
        gross: Number(payroll.gross),
        totalBonus: Number(payroll.totalBonus),
        totalDeduction: Number(payroll.totalDeduction),
        net: Number(payroll.net),
      },
      slipPph21Idr(payroll.items.filter((i) => i.kind === 'DEDUCTION')),
    );
  }

  /** The same slip PDF as `slip`, for the employee's own payroll only. */
  async selfSlip(user: AuthenticatedUser, id: string): Promise<Buffer> {
    const { payroll, employee } = await this.loadSelf(user, id);
    return PayrollService.renderSlip(payroll, employee, await this.depotBlock(payroll));
  }

  private async loadSelf(
    user: AuthenticatedUser,
    id: string,
  ): Promise<{ payroll: PayrollWithItems; employee: Employee }> {
    const employee = await this.employees.getSelf(user);
    const payroll = await this.repo.findById(id);
    if (!payroll || payroll.employeeId !== employee.id) {
      throw new NotFoundException('Payroll tidak ditemukan');
    }
    return { payroll, employee };
  }

  /** Render a salary-slip PDF for one payroll. */
  async slip(user: AuthenticatedUser, id: string): Promise<Buffer> {
    const payroll = await this.load(user, id); // 404 + depot check
    const employee = await this.ownerOf(user, payroll.employeeId);
    // A borrowing depot prints its share; the person's papers are not the slip's business.
    const whole = this.reachesHome(user, employee);
    return PayrollService.renderSlip(
      payroll,
      whole ? employee : redactForLendingDepot(employee),
      // A borrowing depot already holds only its own share as the whole slip; a split block
      // would repeat that one line, so only the home depot and head office get it.
      whole ? await this.depotBlock(payroll) : undefined,
    );
  }

  /**
   * "Pembagian per depot" for a slip print: names and amounts of each part. Empty (no block)
   * with the feature off, for an unsplit slip, or when the split is just the home depot.
   */
  private async depotBlock(payroll: PayrollWithItems): Promise<SlipData['depotShares'] | undefined> {
    if (!this.config.depotAssignmentEnabled || !this.repo.findShares) return undefined;
    const shares = await this.repo.findShares(payroll.id);
    if (shares.length < 2) return undefined;
    const names = (await this.directory?.names(shares.map((s) => s.depotId))) ?? new Map();
    return shares.map((s) => ({
      // Never the id: a reader cannot do anything with eight hex characters.
      name: names.get(s.depotId) ?? 'Depot (nama tidak terbaca)',
      days: s.days,
      gross: s.gross,
      deduction: s.deduction,
      net: s.net,
    }));
  }

  /** One slip layout, shared by the staff route and the employee's own. */
  private static renderSlip(
    payroll: PayrollWithItems,
    employee: Employee,
    depotShares?: SlipData['depotShares'],
  ): Promise<Buffer> {
    return payrollSlipPdf({
      ...(depotShares ? { depotShares } : {}),
      employeeName: employee.fullName,
      employeeCode: employee.employeeCode,
      periodMonth: payroll.periodMonth,
      status: payroll.status,
      lines: payroll.items.map((i) => ({
        label: i.label,
        amount: Math.abs(Number(i.amount)),
        deduction: i.kind === 'DEDUCTION',
      })),
      net: Number(payroll.net),
      pph21NotWithheld: PayrollService.notWithheldOf(payroll),
    });
  }

  /**
   * D1: depot-scoped payroll list. `hrView` reaches MANAGER, SUPERVISOR and
   * ASSISTANT_SUPERVISOR, so without a scope one page of a period handed a depot manager
   * every employee's gross, bonus, deduction and net in the whole chain. Scoped the same
   * way as `attendance.list` — `GET :id` was already scoped, only the list was open.
   */
  // `async` on purpose: `depotScopeIds` throws for a depot outside the caller's set, and a
  // method typed as returning a promise must reject rather than throw past its own signature.
  async list(
    user: AuthenticatedUser,
    query: {
      periodMonth?: string;
      employeeId?: string;
      status?: Payroll['status'];
      depotId?: string;
      page: number;
      pageSize: number;
    },
  ): Promise<{ rows: Payroll[]; total: number; page: number; pageSize: number }> {
    // CA-1-26: four fields, because `/hr/payroll` reads four. See `LeaveService.listSelf`.
    const { rows, total } = await this.repo.list({
      periodMonth: query.periodMonth,
      employeeId: query.employeeId,
      status: query.status,
      depotIds: depotScopeIds(user, query.depotId),
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    });
    if (!this.config.depotAssignmentEnabled) {
      return { rows, total, page: query.page, pageSize: query.pageSize };
    }
    // A depot that only borrowed someone sees its share of their slip, not the whole of it; the
    // helper fields the repository added for that decision do not leave this method.
    const mine = new Set(depotScopeIds(user) ?? []);
    const shaped = rows.map((row) => {
      const { homeDepotId, shares, ...payroll } = row;
      const borrowed =
        mine.size > 0 && !!shares?.length && !(homeDepotId && mine.has(homeDepotId));
      if (!borrowed) return payroll as Payroll;
      const own = shares!.filter((s) => mine.has(s.depotId));
      return PayrollService.withShareTotals(payroll as Payroll, own, []) as unknown as Payroll;
    });
    return { rows: shaped, total, page: query.page, pageSize: query.pageSize };
  }

  /** The caller's OWN payroll history (self-service PWA). Scoped by the linked employee. */
  async listSelf(
    user: AuthenticatedUser,
    query: { periodMonth?: string; page: number; pageSize: number },
  ): Promise<{ rows: Payroll[]; total: number; page: number; pageSize: number }> {
    const employee = await this.employees.getSelf(user);
    // CA-1-26: "Slip Gaji Saya" reads `HrPage<Payroll>` too.
    const { rows, total } = await this.repo.list({
      employeeId: employee.id,
      periodMonth: query.periodMonth,
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    });
    return { rows, total, page: query.page, pageSize: query.pageSize };
  }

  private async load(
    user: AuthenticatedUser,
    id: string,
    opts: { forWrite?: boolean } = {},
  ): Promise<PayrollWithItems> {
    const payroll = await this.repo.findById(id);
    if (!payroll) throw new NotFoundException('Payroll tidak ditemukan');
    if (!this.config.depotAssignmentEnabled) {
      await this.employees.getById(user, payroll.employeeId); // depot check on the owning employee
      return payroll;
    }
    /*
     * With the feature on the decision cannot ask where the person lives TODAY. A loan that has
     * ended leaves the employee at the home depot again, and the depot they were lent to still
     * carries a share of last month's slip and has every right to read exactly that share -
     * `getById` would refuse it as a stranger. So: the home depot (or head office) reads the
     * whole slip; anyone else reads their own share, and a depot with no share gets a 403.
     */
    const employee = await this.employees.findByIdInternal(payroll.employeeId);
    if (!employee) throw new NotFoundException('Karyawan tidak ditemukan');
    if (this.reachesHome(user, employee)) return payroll;

    /*
     * A depot that only BORROWED this person holds `hrView` like any manager, and the full
     * slip - every line, the whole net, what was withheld for tax - belongs to the depot that
     * employs them. It gets its own share and nothing else, and it can never act on it.
     */
    if (opts.forWrite) {
      throw new ForbiddenException('Slip ini milik depot asal karyawan; hanya depot asal atau pusat yang bisa memprosesnya.');
    }
    return this.shareOnly(user, payroll);
  }

  /**
   * The employee a slip pays. Switched off, the usual gated read. On, `load` has already made
   * the access decision (home, or a share), so this is a plain read: asking `getById` again
   * would refuse the very depot `load` just admitted.
   */
  private async ownerOf(user: AuthenticatedUser, employeeId: string): Promise<Employee> {
    if (!this.config.depotAssignmentEnabled) return this.employees.getById(user, employeeId);
    const employee = await this.employees.findByIdInternal(employeeId);
    if (!employee) throw new NotFoundException('Karyawan tidak ditemukan');
    return employee;
  }

  private reachesHome(user: AuthenticatedUser, employee: Pick<Employee, 'depotId' | 'homeDepotId'>): boolean {
    try {
      assertDepotAccess(user, homeDepotOf(employee));
      return true;
    } catch {
      return false;
    }
  }

  /** The caller's own depots' part of a slip, in the shape of the whole one (no lines). */
  async shareOnly(user: AuthenticatedUser, payroll: PayrollWithItems): Promise<PayrollWithItems> {
    const mine = new Set(depotScopeIds(user) ?? []);
    const rows = ((await this.repo.findShares?.(payroll.id)) ?? []).filter((s) => mine.has(s.depotId));
    if (rows.length === 0) {
      throw new ForbiddenException('Akun ini tidak menanggung bagian dari slip ini.');
    }
    return PayrollService.withShareTotals(payroll, rows, []);
  }

  /** The slip with its money replaced by the sum of the given shares. */
  static withShareTotals<T extends Payroll>(payroll: T, rows: PayrollShareRow[], items: PayrollItemInput[] | never[]): T & { items: never[] } {
    const total = (pick: (r: PayrollShareRow) => number) => new Prisma.Decimal(rows.reduce((a, r) => a + pick(r), 0));
    return {
      ...payroll,
      gross: total((r) => r.gross),
      totalBonus: total((r) => r.bonus),
      totalDeduction: total((r) => r.deduction + r.shortfall),
      net: total((r) => r.net),
      presentDays: rows.reduce((a, r) => a + r.days, 0),
      items: items as never[],
    };
  }


  /**
   * M24-17 overtime as a single BONUS line. Returns null when nothing is owed, so a
   * period with no overtime keeps the slip exactly as it was.
   */
  private async overtimeBonus(
    employee: Employee,
    periodMonth: string,
    from: Date,
    to: Date,
    days: WorkedMinutesRow[],
    rota: Rota,
  ): Promise<PayrollItemInput | null> {
    const depotId = employee.depotId;
    if (days.length === 0) return null;

    // The off-day test is the union of the weekly-off weekdays and the dated national
    // holidays — the two are deliberately indistinguishable here (M24-17). The weekly-off
    // half now comes from THIS employee's rota (CA-1-38): a depot-wide CSV paid an off-day
    // multiplier to somebody whose rotation had them rostered that day, and paid a plain
    // rate to somebody working through the rest day their own rotation gave them.
    const holidayDates = new Set(
      this.holidays ? await this.holidays.listDates(depotId, from, to) : [],
    );
    const ruleFor = (workDate: string): DayRule => {
      const weekday = new Date(`${workDate}T00:00:00.000Z`).getUTCDay();
      return rota.ruleFor(weekday, holidayDates.has(workDate) || rota.offWeekdays.has(weekday));
    };

    const breakdown = splitOvertime(
      days.map((d) => ({
        // tz-ok: workDate is @db.Date — the attendance day, already local.
        workDate: d.workDate.toISOString().slice(0, 10),
        workingMinutes: d.workingMinutes,
      })),
      ruleFor,
    );
    if (breakdown.totalMinutes === 0) return null;

    const perMinute = minuteRate(
      employee.salaryType === 'DAILY' ? 'DAILY' : 'MONTHLY',
      employee.monthlyRate != null ? Number(employee.monthlyRate) : 0,
      employee.dailyRate != null
        ? Number(employee.dailyRate)
        : employee.employmentStatus === 'TRAINING'
          ? this.config.dailyRateTraining(depotId)
          : 0,
      await this.workingDays(periodMonth, depotId, from, to, rota.offWeekdays),
      rota.standardMinutes,
    );
    const amount = overtimePay(breakdown, perMinute, {
      multiplier: this.config.overtimeMultiplierPct(depotId) / 100,
      offDayMultiplier: this.config.overtimeOffDayMultiplierPct(depotId) / 100,
    });
    if (amount <= 0) return null;

    const parts = [
      breakdown.regularMinutes > 0 ? `hari kerja ${formatMinutes(breakdown.regularMinutes)}` : null,
      breakdown.offDayMinutes > 0 ? `hari libur ${formatMinutes(breakdown.offDayMinutes)}` : null,
    ].filter(Boolean);
    return { kind: 'BONUS', label: `Lembur (${parts.join(', ')})`, amount };
  }

  /**
   * D3/D6 — how much of the period this person was actually employed for, as a count of
   * working days and as the fraction of the period they represent.
   *
   * `joinDate` and `exitDate` are `@db.Date`, stored as UTC midnight, and `monthRange`
   * produces UTC midnights too, so the whole comparison stays on day keys and never meets
   * a timezone. `workingDaysInRange` yields nothing for an inverted range, which is exactly
   * the "employed for none of this period" case.
   *
   * `contractEndDate` is deliberately NOT a boundary here. The schema calls it "a reminder
   * for HR, not a status change", and it is null for every open-ended employee — clamping
   * pay to it would silently stop paying someone whose renewal paperwork is late, which is
   * a worse failure than the one this fixes. Only a recorded `exitDate` ends the wage —
   * `status: RESIGNED` without one does not shorten the window, it makes `generate` refuse
   * (see D3b there), because a window needs a day and a status is not one.
   */
  private async employmentWindow(
    employee: Employee,
    periodMonth: string,
    from: Date,
    to: Date,
    offDays: ReadonlySet<number>,
  ): Promise<{ employedDays: number; periodDays: number; fraction: number }> {
    const holidayDates = this.holidays
      ? await this.holidays.listDates(employee.depotId, from, to)
      : [];
    const holidays = new Set(holidayDates);

    const join = employee.joinDate ? dayKey(employee.joinDate) : dayKey(from);
    const exit = employee.exitDate ? dayKey(employee.exitDate) : dayKey(to);
    const start = join > dayKey(from) ? join : dayKey(from);
    const end = exit < dayKey(to) ? exit : dayKey(to);

    const employedDays = workingDaysInRange(start, end, holidays, offDays).length;
    const [year, month] = periodMonth.split('-').map(Number);
    const periodDays = workingDaysInMonth(year, month, holidays, offDays);
    return {
      employedDays,
      periodDays,
      // A period with no working days at all (every day a holiday) must not divide by zero,
      // and the honest answer there is "a full share of nothing".
      fraction: periodDays > 0 ? employedDays / periodDays : 1,
    };
  }

  /** Expected working days in the period: calendar days − the rota's off days − holidays. */
  private async workingDays(
    periodMonth: string,
    depotId: string | null,
    from: Date,
    to: Date,
    offDays: ReadonlySet<number>,
  ): Promise<number> {
    const [year, month] = periodMonth.split('-').map(Number);
    const holidayDates = this.holidays ? await this.holidays.listDates(depotId, from, to) : [];
    return workingDaysInMonth(year, month, new Set(holidayDates), offDays);
  }

  /**
   * CA-1-38 — the rota HR actually built, for the employee and the period.
   *
   * Payroll used to read two depot-wide config values and nothing else: every employee of a
   * depot had the same standard day and the same weekly rest days, however carefully HR had
   * built the shift rotation on the /hr/shift screen. The rotation decided who was LATE
   * (attendance reads it, see domain/shift-rotation.ts) and then decided nothing about what
   * anybody was paid.
   *
   * The precedence mirrors attendance's, most specific first: the employee's own assignment
   * for the period, then their fixed shift, then the depot's, then the depot's configured
   * standard. A rotation names a shift per weekday, so a blank weekday IS that employee's
   * rest day and replaces the depot's CSV entirely — a rotation is a whole week, not a
   * supplement to one.
   *
   * A shift is a CLOCK SPAN, not a working day: "08:00–17:00" is nine hours of presence with
   * the break inside it, so the break comes off before it counts as a standard day. The
   * configured `standardWorkingMinutes` is already net (it ships as 480 = eight hours), so
   * nothing is taken off that one. The whole-period `standardMinutes` — the divisor behind
   * the overtime minute rate — is the shift span only when the rota is uniform; a rota that
   * mixes shift LENGTHS has no single "a day is this long", and inventing one would change
   * the wage divisor on a guess, so it falls back to the configured standard.
   */
  private async rotaFor(employee: Employee, from: Date): Promise<Rota> {
    const depotId = employee.depotId;
    const configStandard = this.config.standardWorkingMinutes(depotId);
    const offWeekdays = parseWeeklyOffDays(this.config.weeklyOffDays(depotId));
    /** Shift span by weekday, from a rotation; empty when the rota is a single shift. */
    const spans = new Map<number, number>();
    let flatSpan: number | null = null;

    if (this.shifts) {
      const inForce = assignmentInForce(
        await this.shifts.listAssignmentsUpTo(employee.id, from),
        from,
      );
      const rotation = inForce?.rotationId
        ? await this.shifts.findRotationById(inForce.rotationId)
        : null;
      if (rotation) {
        const pattern = parseRotationPattern(rotation.pattern);
        offWeekdays.clear();
        // De-duplicated: a weekly pattern names two or three shifts across seven days, and
        // this must not be seven queries.
        const byId = new Map<string, number>();
        for (let weekday = 0; weekday <= 6; weekday++) {
          const shiftId = pattern[weekday] ?? null;
          if (!shiftId) {
            offWeekdays.add(weekday);
            continue;
          }
          if (!byId.has(shiftId)) {
            const shift = await this.shifts.findById(shiftId);
            // A dangling id (see ShiftService.remove) means no span, not a zero-hour day.
            byId.set(shiftId, shift ? shiftSpanMinutes(shift.startTime, shift.endTime) : 0);
          }
          const span = byId.get(shiftId) ?? 0;
          if (span > 0) spans.set(weekday, span);
        }
      } else {
        const shiftId = inForce?.shiftId ?? employee.shiftId;
        const shift = shiftId
          ? await this.shifts.findById(shiftId)
          : await this.shifts.findActiveForDepot(depotId);
        const span = shift ? shiftSpanMinutes(shift.startTime, shift.endTime) : 0;
        flatSpan = span > 0 ? span : null;
      }
    }

    const netOf = (span: number, isFriday: boolean): number =>
      Math.max(0, span - this.config.breakMinutes(isFriday, depotId));
    const rostered = new Set<number>(spans.size > 0 ? spans.values() : []);
    if (flatSpan !== null) rostered.add(flatSpan);
    const uniformSpan = rostered.size === 1 ? [...rostered][0] : null;
    return {
      offWeekdays,
      standardMinutes: uniformSpan === null ? configStandard : netOf(uniformSpan, false),
      ruleFor: (weekday, offDay) => {
        const span = spans.get(weekday) ?? flatSpan;
        return {
          standardMinutes: span === null ? configStandard : netOf(span, weekday === FRIDAY),
          breakMinutes: this.config.breakMinutes(weekday === FRIDAY, depotId),
          offDay,
        };
      },
    };
  }

  private basePay(employee: Employee, presentDays: number, employedFraction = 1): number {
    if (employee.salaryType === 'DAILY') {
      const rate =
        employee.dailyRate != null
          ? Number(employee.dailyRate)
          : employee.employmentStatus === 'TRAINING'
            ? this.config.dailyRateTraining(employee.depotId)
            : 0;
      // DAILY already pays per day present, so a joiner is prorated by arithmetic that was
      // always correct. Applying the fraction on top would halve their wage twice.
      return Math.round(rate * presentDays);
    }
    // D3 — MONTHLY was a flat rate whatever slice of the month the person was employed for.
    // Someone joining on the 25th was paid the full month; someone leaving on the 3rd too.
    // A full-month employee has fraction === 1, so their payslip is unchanged to the rupiah.
    return employee.monthlyRate != null
      ? Math.round(Number(employee.monthlyRate) * employedFraction)
      : 0;
  }

  /**
   * D10 — generate a DRAFT payroll for every active employee of one depot.
   *
   * `POST /payroll/generate` takes a single `employeeId`, and the web page is one click per
   * person: a depot of thirty is thirty clicks, with no way to see who was missed. Missing
   * one person is the failure that matters — nobody notices an absent payslip until payday.
   *
   * Reuses `generate` per employee rather than reimplementing it, so every D2/D4/D5/D7 fix
   * applies here unchanged, and so does the next one. Approve and pay stay manual and
   * per-person: this moves no money, it only prepares drafts.
   *
   * Safe to re-run. `@@unique([employeeId, periodMonth])` plus the in-place DRAFT rewrite
   * make a second pass the same work rather than double work.
   *
   * One employee's failure must not decide the other twenty-nine's fate, so failures are
   * collected and returned by name instead of thrown. An empty list back means everyone
   * has a draft; a non-empty one is the list of people to look at.
   */
  async generateBatch(
    user: AuthenticatedUser,
    depotId: string,
    periodMonth: string,
  ): Promise<{ generated: number; failed: { employeeId: string; name: string; reason: string }[] }> {
    if (!PERIOD_RE.test(periodMonth)) {
      throw new BadRequestException('periodMonth harus format YYYY-MM');
    }
    // Once, here, rather than thirty identical failures collected one per employee.
    this.assertPeriodClosed(periodMonth);
    // Through `EmployeeService.list`, which applies `depotScopeIds` — a depot manager
    // cannot batch a depot that is not theirs, and does not need a second check here.
    const { rows } = await this.employees.list(user, {
      depotId,
      status: 'ACTIVE',
      // A lent employee is paid by the depot they belong to, so they belong in ITS batch.
      byHome: this.config.depotAssignmentEnabled,
      page: 1,
      pageSize: 500,
    });

    let generated = 0;
    const failed: { employeeId: string; name: string; reason: string }[] = [];
    // Serial, deliberately: `generate` already fans its own reads out in parallel, and each
    // one is a transaction. Thirty of those at once is how a shared Postgres pool runs out
    // mid-run and leaves half a depot with drafts and no error anybody saw.
    for (const employee of rows) {
      try {
        await this.generate(user, employee.id, periodMonth);
        generated++;
      } catch (e) {
        failed.push({
          employeeId: employee.id,
          name: employee.fullName,
          reason: e instanceof Error ? e.message : 'Gagal membuat payroll',
        });
      }
    }
    return { generated, failed };
  }

  /**
   * CA-1-06 — a month that has not finished cannot be paid.
   *
   * Every number on the slip is reckoned over the WHOLE period: `employmentWindow` counts
   * the month's working days, and `autoAbsentDays` is that count minus the days somebody
   * turned up for. Generated on the 10th, the twenty days that have not happened yet are
   * twenty no-shows, and the absence fine is charged for all of them. Nothing warned about
   * it, and approving the draft locks it — `generate` refuses to re-run once a payroll
   * leaves DRAFT, so the wrong number is the final one.
   *
   * The month is cut in the business zone, not UTC: for the first seven hours of the 1st
   * WIB, `toISOString()` still names last month, and refusing to pay a month that HAS ended
   * is the same bug pointing the other way.
   */
  private assertPeriodClosed(periodMonth: string): void {
    // "YYYY-MM" sorts as it dates, so a string compare IS "this month or later".
    if (periodMonth >= localMonthKey(new Date(), this.config.timeZone)) {
      throw new BadRequestException(
        `Periode ${periodMonth} belum selesai. Payroll baru bisa dibuat setelah bulan itu berakhir.`,
      );
    }
  }

  /** [first-day, last-day] of a YYYY-MM as UTC-midnight dates (matches @db.Date storage). */
  /**
   * December's PPh 21: the year's real liability minus what the year already took.
   *
   * Reads the year to date off the employee's own earlier payslips (see
   * `pph21YearToDate`), so there is one record of what was withheld rather than two.
   * Over-withholding cannot be refunded through payroll — it is logged by name so it
   * reaches the person who files the 1721-A1, and December simply withholds nothing.
   */
  private async decemberPph21(
    employee: { id: string; depotId: string | null },
    input: StatutoryInput,
    decemberBpjsIdr: number,
    rates: StatutoryRates,
    periodMonth: string,
  ): Promise<number> {
    const year = Number(periodMonth.slice(0, 4));
    const ytd: Pph21YearToDate = await this.repo.pph21YearToDate(employee.id, year, periodMonth);
    // HR-05: a month still in DRAFT is not in the year to date, so this reconciliation is
    // short by that month's gross, BPJS and tax. Say so rather than reconcile in silence.
    if (ytd.unapprovedMonths) {
      this.logger.warn(
        `Employee ${employee.id}: ${ytd.unapprovedMonths} earlier month(s) of ${year} still unapproved; ` +
          'December PPh 21 reconciles without them. Approve them and regenerate December.',
      );
    }
    const result = pph21December(input, ytd, decemberBpjsIdr, rates);
    if (result.overWithheldIdr > 0) {
      this.logger.warn(
        `Employee ${employee.id} over-withheld ${result.overWithheldIdr} for ${year}; ` +
          'payroll cannot refund tax — it is claimed on the annual filing (1721-A1).',
      );
    }
    return result.monthlyIdr;
  }

  /**
   * HD-6 A2, read-only. The SALES_TOTAL bonus used to sum sales over a window that cut the
   * month at 07:00 WIB, so every APPROVED/PAID slip of those months is short. Slips are never
   * rewritten (owner decision 2026-11-24); this lists, per employee, what the SALES_TOTAL
   * rules paid on the slip against what they pay on the whole WIB month, for HR to adjust by
   * hand. The rules are the depot's CURRENT active ones, evaluated on the slip's own base pay.
   * `correct`/`difference` are blank where order-service could not be reached - never a zero.
   */
  async salesBonusShortfallReport(
    user: AuthenticatedUser,
    periodMonth: string,
  ): Promise<{ headers: string[]; rows: (string | number)[][] }> {
    // Read like the other HR exports (report-words): the words a person reads, the month as
    // "Desember 2026", the employee by code rather than the uuid the API keys on.
    const headers = [
      'Periode',
      'Kode karyawan',
      'Nama',
      'Status',
      'Aturan',
      'Bonus dibayar',
      'Bonus seharusnya',
      'Selisih',
    ];
    let skipped = 0;
    const rows: (string | number)[][] = [];
    if (!this.bonusRules || !this.sales) return { headers, rows };
    const window = salesWindow(periodMonth);
    const salesByDepot = new Map<string, Promise<number | null>>();
    const rulesByDepot = new Map<string, Promise<BonusRule[]>>();
    for (let page = 1; ; page++) {
      const { rows: slips } = await this.repo.list({
        periodMonth,
        depotIds: depotScopeIds(user),
        skip: (page - 1) * 100,
        take: 100,
      });
      for (const slip of slips) {
        if (slip.status !== 'APPROVED' && slip.status !== 'PAID') continue;
        let loaded: Employee;
        let full: PayrollWithItems | null;
        try {
          [loaded, full] = await Promise.all([
            this.employees.getById(user, slip.employeeId),
            this.repo.findById(slip.id),
          ]);
        } catch (err) {
          // Only what getById really throws for "no such employee" / "not yours" is skipped;
          // a database or network error must fail the report, not hide as a skipped row.
          if (!(err instanceof NotFoundException || err instanceof ForbiddenException)) throw err;
          skipped++;
          continue;
        }
        // The depot generate() prices from: the home depot when depots can lend staff.
        const home = this.config.depotAssignmentEnabled ? homeDepotOf(loaded) : loaded.depotId;
        const employee = { depotId: home };
        const depot = employee.depotId ?? '';
        if (!rulesByDepot.has(depot)) {
          rulesByDepot.set(depot, this.bonusRules.listActiveForDepot(employee.depotId));
        }
        const rules = (await rulesByDepot.get(depot)!).filter((r) => r.metric === 'SALES_TOTAL');
        if (rules.length === 0 || !full) continue;
        if (!salesByDepot.has(depot)) {
          salesByDepot.set(
            depot,
            employee.depotId
              ? this.sales.depotSales(employee.depotId, window.from, window.to).catch(() => null)
              : Promise.resolve(null),
          );
        }
        const salesTotal = await salesByDepot.get(depot)!;
        const ids = new Set(rules.map((r) => r.id));
        const paid = full.items
          .filter((i) => i.kind === 'BONUS' && i.sourceRef && ids.has(i.sourceRef))
          .reduce((t, i) => t + rupiah(i.amount), 0);
        const ctx: BonusContext = {
          presentDays: 0,
          workingDays: 0,
          lateDays: 0,
          isDepotManager: false,
          salesTotal,
          basePay: full.items
            .filter((i) => i.kind === 'BASE')
            .reduce((t, i) => t + rupiah(i.amount), 0),
        };
        const correct =
          salesTotal === null
            ? null
            : rules.reduce(
                (t, r) =>
                  t +
                  evalBonusRule(
                    {
                      metric: 'SALES_TOTAL',
                      op: r.op as CompareOp,
                      threshold: Number(r.threshold),
                      rewardKind: r.rewardKind as RewardKind,
                      rewardValue: Number(r.rewardValue),
                      maxIdr: r.maxIdr == null ? null : Number(r.maxIdr),
                    },
                    ctx,
                  ),
                0,
              );
        if (paid === 0 && !correct) continue;
        rows.push([
          periodLabel(periodMonth),
          loaded.employeeCode,
          slip.employeeName ?? '',
          wordOf(PAYROLL_STATUS_WORD, slip.status),
          rules.length,
          paid,
          correct ?? '',
          correct === null ? '' : correct - paid,
        ]);
      }
      if (slips.length < 100) break;
    }
    // The caveat travels with the file, not only the screen it was downloaded from.
    rows.push([
      '',
      '',
      `CATATAN: ${SALES_SHORTFALL_NOTE}${skipped ? ` ${skipped} slip dilewati (karyawan tidak ditemukan atau di luar cakupan).` : ''}`,
      '',
      '',
      '',
      '',
      '',
    ]);
    return { headers, rows };
  }

  private monthRange(periodMonth: string): { from: Date; to: Date } {
    const [y, m] = periodMonth.split('-').map(Number);
    return {
      from: new Date(Date.UTC(y, m - 1, 1)),
      to: new Date(Date.UTC(y, m, 0)),
    };
  }
}

/** Printed in the sales-bonus shortfall file itself (and its PDF subtitle). */
export const SALES_SHORTFALL_NOTE =
  'Dihitung dengan aturan bonus SALES_TOTAL yang berlaku HARI INI, bukan aturan saat slip dibuat; aturan yang sudah dihapus atau dinonaktifkan tidak dibandingkan.';

/**
 * The LOCAL day key of a `@db.Date` value. Those are stored as UTC-midnight, so the UTC
 * slice IS the local date — `toLocaleDateString` would shift it back a day in WIB.
 */
function dayKey(d: Date): string {
  // tz-ok: @db.Date values are stored UTC-midnight, so the UTC slice IS the local day —
  // `toLocaleDateString` would shift it BACK a day in WIB.
  return d.toISOString().slice(0, 10);
}

/**
 * Shrink loan installments — newest first — until `net` is no longer negative, dropping any
 * line that ends up at zero rather than printing "Cicilan pinjaman 0" on a payslip.
 *
 * Only loans are touched: an installment not taken this month is still owed next month, so
 * deferring it costs nobody anything. A fine or a statutory withholding is not a debt that
 * can be moved, so those stay whole and the caller floors what is left.
 *
 * Mutates `items` (and the shared line objects in `loanLines`) and returns the new net.
 */
function deferLoanInstallments(
  items: PayrollItemInput[],
  loanLines: PayrollItemInput[],
  net: number,
): number {
  for (let i = loanLines.length - 1; i >= 0 && net < 0; i--) {
    const line = loanLines[i];
    const relief = Math.min(line.amount, -net);
    line.amount -= relief;
    net += relief;
    if (line.amount === 0) items.splice(items.indexOf(line), 1);
  }
  return net;
}

function sum(items: PayrollItemInput[], kind: PayrollItemInput['kind']): number {
  return items.filter((i) => i.kind === kind).reduce((t, i) => t + i.amount, 0);
}
