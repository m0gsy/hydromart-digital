import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AuthenticatedUser,
  ImportSummary,
  assertDepotAccess,
  depotScopeIds,
  ownerCan,
  Role,
  localDayKey,
  runImport,
} from '@hydromart/platform';
import { homeDepotOf } from '../../domain/depot-on';

import {
  Employee,
  LeaveBalance,
  LeaveRequest,
  LeaveStatus,
  LeaveType,
} from '../../../prisma/generated/client';
import { calendarDayText, parseWeeklyOffDays } from '../../domain/calendar';
import { annualLeaveQuotaFor } from '../../domain/tenure';
import {
  BLOCKING_STATUSES,
  LEAVE_TYPE_WORD,
  LeaveAction,
  deductsQuota,
  leaveLabel,
  leaveWorkingDays,
  nextStatus,
  rangesOverlap,
} from '../../domain/leave';
import { HrConfigService } from '../../config/hr-config.service';
import {
  ATTENDANCE_REPOSITORY,
  AttendanceRepository,
  ManualBatchEntry,
} from '../ports/attendance.repository';
import { HOLIDAY_REPOSITORY, HolidayRepository } from '../ports/holiday.repository';
import { LEAVE_REPOSITORY, LeaveRepository } from '../ports/leave.repository';
import { NOTIFICATION_PORT, NotificationPort } from '../ports/notification.port';
import { PAYROLL_REPOSITORY, PayrollRepository } from '../ports/payroll.repository';
import { SUPERVISION_PORT, SupervisionPort } from '../ports/supervision.port';
import { assertAssistantDecides, decidingAssistant } from './assistant-decides';
import { EmployeeService } from './employee.service';
import { assertOwnersPerson, isOwnersPerson } from './assert-row-depot';

export interface SubmitLeaveInput {
  type: LeaveType;
  startDate: string;
  endDate: string;
  reason: string;
  attachmentUrl?: string;
}

// tz-ok: leave startDate/endDate are @db.Date — whole local days, stored UTC-midnight.
const ISO_DAY = (d: Date | string): string =>
  (typeof d === 'string' ? new Date(d) : d).toISOString().slice(0, 10);

const OVERLAP_MESSAGE = 'Sudah ada pengajuan cuti pada rentang tanggal tersebut';

/**
 * Leave applications: employee submits, manager decides, HR decides. An approval is what
 * finally writes LEAVE attendance rows — which is how leave reaches payroll, since the
 * payroll engine already reads leaveDays off the attendance summary. Nothing in payroll
 * changes because of this module.
 */
@Injectable()
export class LeaveService {
  private readonly logger = new Logger(LeaveService.name);

  constructor(
    @Inject(LEAVE_REPOSITORY) private readonly repo: LeaveRepository,
    @Inject(ATTENDANCE_REPOSITORY) private readonly attendance: AttendanceRepository,
    private readonly employees: EmployeeService,
    private readonly config: HrConfigService,
    // Required, and before the optional ports on purpose: a build that forgot to provide it must fail
    // to start, not quietly let the wrong person decide.
    @Inject(SUPERVISION_PORT) private readonly supervision: SupervisionPort,
    @Optional() @Inject(HOLIDAY_REPOSITORY) private readonly holidays?: HolidayRepository,
    @Optional() @Inject(NOTIFICATION_PORT) private readonly notifications?: NotificationPort,
    // Last again (HR-8): absent (specs), no slip is asked about when leave is approved or revoked.
    @Optional() @Inject(PAYROLL_REPOSITORY) private readonly payrolls?: PayrollRepository,
  ) {}

  // ── employee side ───────────────────────────────────────────────────

  async submit(user: AuthenticatedUser, input: SubmitLeaveInput): Promise<LeaveRequest> {
    return this.fileFor(await this.employees.getSelf(user), input);
  }

  /**
   * CA-1-44 — HR files leave for somebody else.
   *
   * `submit` resolves the applicant with `getSelf`, so the only person who could ever apply
   * was the applicant, from a logged-in session. That leaves out the ones who most need it:
   * an employee record may exist with no auth account at all (`authSubjectId` is nullable),
   * and a courier who phones in sick at 5am has no way to file anything. HR held the phone
   * call and could not write it down, so those days were entered as ABSENT corrections and
   * the leave ledger never saw them.
   *
   * It enters the SAME queue rather than being approved on the spot: who may approve leave
   * is a decision this row is not entitled to change, and HR filing it is not HR approving
   * it. The depot check is the employee's own, exactly as every other HR write here.
   */
  async submitFor(
    user: AuthenticatedUser,
    employeeId: string,
    input: SubmitLeaveInput,
  ): Promise<LeaveRequest> {
    const employee = await this.employees.getById(user, employeeId);
    assertOwnersPerson(user, employee);
    return this.fileFor(employee, input);
  }

  private async fileFor(employee: Employee, input: SubmitLeaveInput): Promise<LeaveRequest> {
    const start = ISO_DAY(input.startDate);
    const end = ISO_DAY(input.endDate);
    if (end < start) throw new BadRequestException('Tanggal selesai sebelum tanggal mulai');
    // HR-16: bounded. The range is walked day by day to count working days, and an approved one
    // writes a row per day; nothing stopped a request spanning decades.
    if ((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 >= 366) {
      throw new BadRequestException('Rentang cuti maksimal 1 tahun (366 hari)');
    }

    // Working days and quota are the HOME depot's rules; only the queue it lands in is the
    // depot the person is working at.
    const days = await this.workingDaysFor(homeDepotOf(employee), start, end);
    if (days.length === 0) {
      throw new BadRequestException('Rentang tanggal tidak memuat hari kerja');
    }

    // Said early, so a plain overlap is refused before the quota is looked at. This read alone is not
    // the guard (HR-8): the filing below checks again, under a lock, in the same step as its insert.
    const blocking = await this.repo.listBlocking(employee.id, [...BLOCKING_STATUSES]);
    if (blocking.some((r) => rangesOverlap(start, end, ISO_DAY(r.startDate), ISO_DAY(r.endDate)))) {
      throw new ConflictException(OVERLAP_MESSAGE);
    }

    if (deductsQuota(input.type)) {
      const balance = await this.balanceFor(employee, new Date(`${start}T00:00:00.000Z`));
      if (balance.usedDays + days.length > balance.quotaDays) {
        throw new ConflictException(
          `Sisa kuota cuti ${balance.quotaDays - balance.usedDays} hari, pengajuan ${days.length} hari`,
        );
      }
    }

    // HR-8: the overlap check and the insert are one locked step. Two submits racing (a double tap, or
    // HR and the employee at once) each passed the read above, and both used to land over the same days.
    const request = await this.repo.createUnlessOverlapping(
      {
        employeeId: employee.id,
        depotId: employee.depotId,
        type: input.type,
        startDate: new Date(`${start}T00:00:00.000Z`),
        endDate: new Date(`${end}T00:00:00.000Z`),
        workingDays: days.length,
        reason: input.reason,
        attachmentUrl: input.attachmentUrl ?? null,
      },
      BLOCKING_STATUSES,
    );
    if (!request) throw new ConflictException(OVERLAP_MESSAGE);

    await this.notifyDeciders(employee, request);
    return request;
  }

  // CA-1-26: the repository answers `{ rows, total }`, and every HR console screen reads
  // `HrPage<T>` — four fields. The two the repository does not know are the two the CALLER
  // chose, so they are added here rather than pushed down into a repository that has no
  // business knowing what a page is. Same shape the attendance and employee lists already
  // return; this endpoint was one of five that quietly answered two fields of four.
  async listSelf(
    user: AuthenticatedUser,
    page = 1,
    pageSize = 20,
  ): Promise<{ rows: LeaveRequest[]; total: number; page: number; pageSize: number }> {
    const employee = await this.employees.getSelf(user);
    const { rows, total } = await this.repo.list({
      employeeId: employee.id,
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    return { rows, total, page, pageSize };
  }

  async myBalance(user: AuthenticatedUser, year?: number): Promise<LeaveBalance> {
    const employee = await this.employees.getSelf(user);
    // The balance year is the BUSINESS year. `new Date().getUTCFullYear()` is still last year for
    // the first seven hours of 1 January WIB, so the screen showed the expired balance.
    const wibYear = Number(localDayKey(new Date(), this.config.timeZone).slice(0, 4));
    return this.balanceFor(employee, new Date(Date.UTC(year ?? wibYear, 0, 1)));
  }

  /**
   * Opening leave balances (CSV wizard), keyed by staff code. Without this, migrating
   * mid-year silently gives everyone a fresh full quota and the days they already took this
   * year vanish — so this is the one path that writes `usedDays` outright.
   *
   * A year that already has a row is overwritten, and says so: the file is the correction.
   */
  async importBalances(
    user: AuthenticatedUser,
    rows: { employeeCode: string; year: number; quotaDays: number; usedDays?: number }[],
  ): Promise<ImportSummary> {
    return runImport(rows, async (row) => {
      const employee = await this.employees.getByCode(user, row.employeeCode);
      const usedDays = row.usedDays ?? 0;
      if (usedDays > row.quotaDays) {
        throw new BadRequestException('usedDays tidak boleh melebihi quotaDays');
      }
      const { balance, existed } = await this.repo.setBalance(
        employee.id,
        row.year,
        row.quotaDays,
        usedDays,
      );
      return { status: existed ? 'updated' : 'created', id: balance.id };
    });
  }

  /**
   * HR-17: HR takes back an APPROVED leave, with a reason.
   *
   * APPROVED used to be terminal, yet it blocked overlapping requests and held quota, and nothing
   * could undo it. The request becomes CANCELLED (reason kept as the decision note), the quota for
   * the days still AHEAD comes back, and their LEAVE rows are removed. Days already taken stay
   * taken and stay charged: the past is not rewritten. The approver stamps are left as they were.
   * A leave that is wholly in the past has nothing left to revoke.
   */
  async revoke(user: AuthenticatedUser, id: string, reason: string): Promise<LeaveRequest> {
    const why = reason?.trim() ?? '';
    if (why.length < 3) throw new BadRequestException('Alasan pencabutan wajib diisi');
    const request = await this.get(id);
    assertDepotAccess(user, request.depotId);
    await this.assertOwnPerson(user, request);
    const self = await this.employees.findByAuthSubjectId(user.sub);
    if (self && self.id === request.employeeId) {
      throw new ForbiddenException('Tidak bisa mencabut cuti Anda sendiri');
    }
    if (!nextStatus(request.status, 'HR_REVOKE')) {
      throw new ConflictException(`Pengajuan berstatus ${request.status} tidak bisa dicabut`);
    }
    const today = localDayKey(new Date(), this.config.timeZone);
    const days = await this.workingDaysFor(
      request.depotId,
      ISO_DAY(request.startDate),
      ISO_DAY(request.endDate),
    );
    const ahead = days.filter((d) => d > today);
    if (ahead.length === 0) {
      throw new ConflictException('Semua hari cuti ini sudah lewat, tidak ada yang bisa dicabut');
    }
    await this.assertSlipsOpen(request.employeeId, ahead, 'mencabut cuti');
    // HR-8: the decision, the quota back and the LEAVE rows gone are one transaction.
    const updated = await this.repo.revoke(
      request.id,
      request.status,
      { status: 'CANCELLED', decisionNote: `Dicabut HR: ${why}` },
      deductsQuota(request.type)
        ? { year: request.startDate.getUTCFullYear(), days: ahead.length }
        : null,
      ahead.map((d) => new Date(`${d}T00:00:00.000Z`)),
    );
    if (!updated) throw new ConflictException('Pengajuan ini sudah diputuskan orang lain');
    await this.notifyEmployee(updated, 'REJECTED');
    return updated;
  }

  async cancel(user: AuthenticatedUser, id: string): Promise<LeaveRequest> {
    const employee = await this.employees.getSelf(user);
    const request = await this.get(id);
    // Only your own application, and only while nobody has finished deciding it.
    if (request.employeeId !== employee.id) {
      throw new ForbiddenException('Bukan pengajuan cuti Anda');
    }
    return this.applyDecision(request, 'CANCEL', { actor: user.sub });
  }

  // ── approver side ───────────────────────────────────────────────────

  // CA-1-26: see `listSelf`. Here the defaults are resolved in the method, so the page the
  // caller actually got is a fact only this method holds — the screen was casting it in.
  async listForApproval(
    user: AuthenticatedUser,
    query: { depotId?: string; status?: LeaveStatus; page?: number; pageSize?: number } = {},
  ): Promise<{ rows: LeaveRequest[]; total: number; page: number; pageSize: number }> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const { rows, total } = await this.repo.list({
      depotIds: depotScopeIds(user, query.depotId),
      status: query.status,
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    return { rows, total, page, pageSize };
  }

  async decideManager(
    user: AuthenticatedUser,
    id: string,
    approve: boolean,
    note?: string,
  ): Promise<LeaveRequest> {
    const request = await this.get(id);
    assertDepotAccess(user, request.depotId);
    const alone = await this.decidesAlone(user, request);
    await this.assertMayDecide(user, request, alone);
    // They sign for the company depots they are recorded at and nowhere else: a franchise depot's first
    // signature stays its owner's or a manager's.
    if (!alone && user.role === Role.ASSISTANT_SUPERVISOR) {
      throw new ForbiddenException('Cuti di depot ini tidak diputuskan oleh asisten supervisor.');
    }
    // A franchise owner is both signatures over their own people, so their one approval is the whole
    // decision. Should the second refuse (quota, a closed month), the request waits signed once.
    // Not so for somebody lent in or a manager: there they sign the first stage, as they always have.
    // A company depot's assistant supervisor is both signatures too (owner, 2027-01-01).
    let both = approve && alone;
    if (approve && ownerCan(user, 'ownerStaff', request.depotId)) {
      const person = await this.employees.findByIdInternal(request.employeeId);
      both = !!person && isOwnersPerson(user, person);
    }
    const signed = await this.applyDecision(request, approve ? 'MANAGER_APPROVE' : 'MANAGER_REJECT', {
      actor: user.sub,
      note,
      quiet: both,
    });
    return both ? this.applyDecision(signed, 'HR_APPROVE', { actor: user.sub, note }) : signed;
  }

  async decideHr(
    user: AuthenticatedUser,
    id: string,
    approve: boolean,
    note?: string,
  ): Promise<LeaveRequest> {
    const request = await this.get(id);
    assertDepotAccess(user, request.depotId);
    await this.assertOwnPerson(user, request);
    await this.assertMayDecide(user, request, await this.decidesAlone(user, request));
    return this.applyDecision(request, approve ? 'HR_APPROVE' : 'HR_REJECT', {
      actor: user.sub,
      note,
    });
  }

  /**
   * Two stages, two people — CA-1-40.
   *
   * Both decision paths checked one thing: does this account reach the request's depot.
   * `leaveApprove` (stage 1) is MANAGER + HR and `hrAdmin` (stage 2) includes HR, so an HR
   * staffer with an employee record of their own held BOTH stages over their OWN
   * application — the two-stage flow collapsed into one click by the applicant.
   *
   * Two rules, in the one place both stages pass through:
   *
   * 1. The applicant never decides their own request, at either stage. A rejection is a
   *    decision too, so this is not "cannot self-approve": `cancel()` is the path an
   *    applicant has over their own row, and it stays untouched.
   * 2. Stage 2 is not signed by whoever signed stage 1. Two signatures from one account are
   *    one signature written twice, which is exactly what "dua tahap sekaligus" describes.
   *    A franchise owner is excused at their own depot (owner, 2026-12-29): nobody there stands
   *    above them to sign the second. So is whoever decides alone (`decidesAlone`).
   *
   * `findByAuthSubjectId` rather than `getSelf`: an approver with no employee record of
   * their own is normal (head office, the superuser) and must not 404 here.
   */
  private async assertMayDecide(
    user: AuthenticatedUser,
    request: LeaveRequest,
    alone: boolean,
  ): Promise<void> {
    if (
      !alone &&
      request.managerDecidedBy &&
      request.managerDecidedBy === user.sub &&
      !ownerCan(user, 'ownerStaff', request.depotId)
    ) {
      throw new ForbiddenException(
        'Tahap kedua harus diputuskan orang lain, bukan pemutus tahap pertama',
      );
    }
    const self = await this.employees.findByAuthSubjectId(user.sub);
    if (self && self.id === request.employeeId) {
      throw new ForbiddenException('Tidak bisa memutuskan pengajuan cuti Anda sendiri');
    }
  }

  /**
   * Owner decision 2027-01-01: at a company depot leave is decided by the depot's assistant
   * supervisor alone. One answer is the whole decision, and a manager or HR is refused; a super admin
   * stays as the fallback. False: the two signatures, as before.
   *
   * The assistant's own leave takes the two signatures too, because nobody decides their own.
   */
  private async decidesAlone(user: AuthenticatedUser, request: LeaveRequest): Promise<boolean> {
    const assistant = await decidingAssistant(this.supervision, request.depotId);
    if (!assistant) return false;
    const applicant = await this.employees.findByIdInternal(request.employeeId);
    if (applicant?.authSubjectId === assistant) return false;
    assertAssistantDecides(user, assistant, 'Cuti ini diputuskan oleh asisten supervisor depotnya.');
    return true;
  }

  // ── internals ───────────────────────────────────────────────────────

  /**
   * The last word on leave spends the quota of the depot a person BELONGS to, and the request sits at
   * the one they are working at. A franchise owner has it for their own people (`assertOwnersPerson`).
   */
  private async assertOwnPerson(user: AuthenticatedUser, request: LeaveRequest): Promise<void> {
    if (user.role !== Role.FRANCHISE_OWNER) return;
    assertOwnersPerson(user, await this.employees.getById(user, request.employeeId));
  }

  private async get(id: string): Promise<LeaveRequest> {
    const request = await this.repo.findById(id);
    if (!request) throw new NotFoundException('Pengajuan cuti tidak ditemukan');
    return request;
  }

  /** One place where a status actually moves, so every transition is checked the same way. */
  private async applyDecision(
    request: LeaveRequest,
    action: LeaveAction,
    /** `quiet`: another decision follows at once, so nobody is told about this one. */
    ctx: { actor: string; note?: string; quiet?: boolean },
  ): Promise<LeaveRequest> {
    const status = nextStatus(request.status, action);
    if (!status) {
      throw new ConflictException(
        `Pengajuan berstatus ${request.status} tidak bisa ${action.toLowerCase()}`,
      );
    }
    if (status === 'REJECTED' && !ctx.note?.trim()) {
      // The employee reads this. A rejection with no reason is a decision they cannot act on.
      throw new BadRequestException('Alasan penolakan wajib diisi');
    }

    const now = new Date();
    const stage = action.startsWith('MANAGER')
      ? { managerDecidedBy: ctx.actor, managerDecidedAt: now }
      : action.startsWith('HR')
        ? { hrDecidedBy: ctx.actor, hrDecidedAt: now }
        : {};
    /*
     * Claim the quota BEFORE the decision, and decide on the status that was read.
     *
     * Both used to be a read followed by an unconditional write: two approvers both passed
     * `nextStatus`, both settled, and the quota was charged twice; an approval racing a
     * cancel could leave a CANCELLED request with its days already spent. Now the quota claim
     * is one statement bounded by `quotaDays` (over-quota is refused, nothing is charged)
     * and the decision only lands if the request is still where we read it. A loser hands
     * its claimed days back and changes nothing else.
     */
    let claimed = 0;
    let attendance: ManualBatchEntry[] = [];
    if (status === 'APPROVED') {
      const days = await this.workingDaysFor(
        request.depotId,
        ISO_DAY(request.startDate),
        ISO_DAY(request.endDate),
      );
      // Before anything is claimed or written: a closed month is refused with nothing to undo.
      await this.assertSlipsOpen(request.employeeId, days, 'menyetujui cuti');
      attendance = await this.attendanceFor(request, days);
      if (deductsQuota(request.type)) {
        claimed = days.length;
        await this.claimQuota(request, claimed);
      }
    }
    const decision = {
      status,
      ...stage,
      ...(ctx.note !== undefined ? { decisionNote: ctx.note ?? null } : {}),
    };
    let updated: LeaveRequest | null;
    try {
      // HR-8: an approval also re-checks, under the employee's lock, that no other leave of theirs is
      // already approved over these days; a refusal there throws, so the claim goes back like a loss.
      updated =
        status === 'APPROVED'
          ? await this.repo.approve(request.id, request.status, decision, attendance)
          : await this.repo.decide(request.id, request.status, decision);
    } catch (error) {
      await this.giveBack(request, claimed);
      throw error;
    }
    if (!updated) {
      await this.giveBack(request, claimed);
      throw new ConflictException('Pengajuan ini sudah diputuskan orang lain');
    }

    if (ctx.quiet) return updated;
    await this.notifyEmployee(updated);
    // Stage one signed: the request now waits for HR, who had no way to know.
    if (updated.status === 'PENDING_HR') await this.notifyWaitingHr(updated, ctx.actor);
    return updated;
  }

  /** Days claimed for an approval that did not happen go back to the balance. */
  private async giveBack(request: LeaveRequest, claimed: number): Promise<void> {
    if (claimed > 0) {
      await this.repo.releaseUsedDays(
        request.employeeId,
        request.startDate.getUTCFullYear(),
        claimed,
      );
    }
  }

  /**
   * HR-8: leave writes the LEAVE attendance rows payroll counts (and revoking removes them), so for a
   * month whose slip is already APPROVED or PAID it would change what that slip was priced on, after
   * the fact. Refused until the slip is unapproved; a DRAFT is regenerated and stays open. Same
   * wording as an attendance correction into a closed month.
   */
  private async assertSlipsOpen(
    employeeId: string,
    days: readonly string[],
    doing: string,
  ): Promise<void> {
    if (!this.payrolls) return;
    for (const period of new Set(days.map((d) => d.slice(0, 7)))) {
      const slip = await this.payrolls.findByEmployeeAndPeriod(employeeId, period);
      if (slip && slip.status !== 'DRAFT') {
        throw new ConflictException(
          `Slip ${period} sudah ${slip.status === 'PAID' ? 'dibayar' : 'disetujui'} - batalkan persetujuannya dulu sebelum ${doing}`,
        );
      }
    }
  }

  private async claimQuota(request: LeaveRequest, days: number): Promise<void> {
    const year = request.startDate.getUTCFullYear();
    if (await this.repo.claimUsedDays(request.employeeId, year, days)) return;
    const balance = await this.repo.findBalance(request.employeeId, year);
    if (!balance) throw new NotFoundException('Saldo cuti tidak ditemukan');
    throw new ConflictException(
      `Sisa kuota cuti ${balance.quotaDays - balance.usedDays} hari, pengajuan ${days} hari`,
    );
  }

  /**
   * An approval is only real once the days exist in attendance: payroll counts leaveDays
   * from there, and the depot roster reads the same rows. The quota is claimed in
   * `applyDecision`, never on submit — a pending request must not cost anyone a day that
   * was later refused. HR-8: this only reads; the approval writes the rows in its own
   * transaction, so the leave and its days commit together.
   */
  private async attendanceFor(request: LeaveRequest, days: string[]): Promise<ManualBatchEntry[]> {
    const entries: ManualBatchEntry[] = [];
    for (const day of days) {
      const workDate = new Date(`${day}T00:00:00.000Z`);
      // HR-02: approval used to upsert straight over whatever the day held. A day the person
      // actually punched in and worked is worked; marking it LEAVE erased a real punch (and
      // the pay that follows it) with no trace. Leave only fills days that were not worked, and
      // changing an existing row is written to the adjustment trail like any other correction.
      const existing = await this.attendance.findByEmployeeAndDate(request.employeeId, workDate);
      if (
        existing &&
        (existing.checkInAt || existing.status === 'PRESENT' || existing.status === 'LATE')
      ) {
        continue;
      }
      entries.push({
        write: { employeeId: request.employeeId, depotId: request.depotId, workDate, status: 'LEAVE' },
        ...(existing
          ? {
              trail: {
                attendanceId: existing.id,
                // The person reading the trail is told which leave, never its id.
                reason: `Diubah menjadi cuti (${leaveLabel(request.type, request.startDate, request.endDate)})`,
                before: { status: existing.status },
                after: { status: 'LEAVE' },
                approvedBy: null,
              },
            }
          : {}),
      });
    }
    return entries;
  }

  private async workingDaysFor(
    depotId: string | null,
    start: string,
    end: string,
  ): Promise<string[]> {
    const holidays = this.holidays
      ? await this.holidays.listDates(
          depotId,
          new Date(`${start}T00:00:00.000Z`),
          new Date(`${end}T00:00:00.000Z`),
        )
      : [];
    return leaveWorkingDays(
      start,
      end,
      new Set(holidays),
      parseWeeklyOffDays(this.config.weeklyOffDays(depotId)),
    );
  }

  /**
   * CA-1-46: the quota is prorated in the employee's first calendar year and full after,
   * so a November joiner is no longer handed a full year of leave for two months of work.
   *
   * The row is still written once, by `ensureBalance`'s deliberately empty update — a
   * balance created before this shipped keeps the flat number it was born with, and the
   * opening-balance CSV import stays the one way to correct it.
   */
  private async balanceFor(employee: Employee, when: Date): Promise<LeaveBalance> {
    const year = when.getUTCFullYear();
    return this.repo.ensureBalance(
      employee.id,
      year,
      annualLeaveQuotaFor(
        this.config.annualLeaveQuotaDays(homeDepotOf(employee)),
        employee.joinDate,
        year,
      ),
    );
  }

  /**
   * Stage one waits for a signature: tell everybody who may give it. One row with the depot and no
   * recipient; crm-service finds the people (the depot's supervision chain, its owners, and the
   * network roles holding `leaveApprove`), because the one supervisor this used to find is not the
   * only person who may decide, and an employee with no login, whom HR files for, had nobody told at
   * all. The applicant is never woken for their own request.
   *
   * Fail-open by construction: the notification port itself never throws (see A2).
   */
  private async notifyDeciders(employee: Employee, request: LeaveRequest): Promise<void> {
    if (!this.notifications) return;
    await this.notifications.notify(
      'LEAVE_SUBMITTED',
      employee.phone,
      {
        name: employee.fullName,
        // People read these: "cuti tahunan … 6 Juli 2026", never ANNUAL or 2026-07-06.
        type: LEAVE_TYPE_WORD[request.type],
        from: calendarDayText(request.startDate),
        to: calendarDayText(request.endDate),
        // Flow 6a: crm opens this request (an id, never copy: no template names it).
        leaveId: request.id,
        ...(employee.authSubjectId ? { notFor: employee.authSubjectId } : {}),
      },
      null,
      request.depotId,
    );
  }

  /**
   * Stage two waits for HR. Not the applicant, and not whoever signed stage one (the same person may
   * not sign both, see assertMayDecide). A failed lookup costs the notice, never the decision that
   * is already saved.
   */
  private async notifyWaitingHr(request: LeaveRequest, stageOneSigner: string): Promise<void> {
    if (!this.notifications) return;
    try {
      const employee = await this.employees.findByIdInternal(request.employeeId);
      if (!employee) return;
      await this.notifications.notify(
        'LEAVE_WAITING_HR',
        employee.phone,
        {
          name: employee.fullName,
          type: LEAVE_TYPE_WORD[request.type],
          from: calendarDayText(request.startDate),
          to: calendarDayText(request.endDate),
          leaveId: request.id,
          notFor: [employee.authSubjectId, stageOneSigner].filter(Boolean).join(','),
        },
        null,
        request.depotId,
      );
    } catch (error) {
      this.logger.warn(`Leave ${request.id} is waiting for HR but nobody was told: ${(error as Error).message}`);
    }
  }

  private async notifyEmployee(
    request: LeaveRequest,
    // HR-17: a revoked leave is CANCELLED but reads to the employee as a rejection of what was approved.
    outcome?: 'APPROVED' | 'REJECTED',
  ): Promise<void> {
    if (!this.notifications) return;
    const result = outcome ?? request.status;
    if (result !== 'APPROVED' && result !== 'REJECTED') return;
    const employee = await this.employees.findByIdInternal(request.employeeId);
    if (!employee?.authSubjectId) return;
    await this.notifications.notify(
      result === 'APPROVED' ? 'LEAVE_APPROVED' : 'LEAVE_REJECTED',
      employee.phone,
      {
        name: employee.fullName,
        // People read these: "cuti tahunan … 6 Juli 2026", never ANNUAL or 2026-07-06.
        type: LEAVE_TYPE_WORD[request.type],
        from: calendarDayText(request.startDate),
        to: calendarDayText(request.endDate),
        reason: request.decisionNote ?? '-',
        leaveId: request.id,
      },
      employee.authSubjectId,
    );
  }
}
