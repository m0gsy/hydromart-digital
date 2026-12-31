import { randomUUID } from 'node:crypto';

import { BadRequestException, ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { AuthenticatedUser } from '@hydromart/platform';
import { AuditBeforeStore, auditBeforeStorage } from '@hydromart/platform/dist/nest/audit-before';

import { CashbookEntry, CashDirection } from '../../src/domain/cashbook';
import { ClosingInputs, ClosingReport } from '../../src/domain/closing';
import {
  CashbookDateRange,
  CashbookRepository,
  CreateCashbookEntryData,
} from '../../src/application/ports/cashbook.repository';
import {
  CloseDayData,
  DailyCloseRecord,
  DailyCloseRepository,
} from '../../src/application/ports/daily-close.repository';
import { DailyCloseService } from '../../src/application/services/daily-close.service';
import { InMemoryDepotRepository } from '../support/fakes';
import { OwnershipType } from '../../src/domain/inventory';

const DAY = '2026-08-04';

class FakeCashbook implements CashbookRepository {
  // CA-2-22: corrections are not this suite's subject, but the port grew two reads and a
  // fake that lies about the interface is worse than no fake.
  async findById(): Promise<null> {
    return null;
  }
  async findReversalOf(): Promise<null> {
    return null;
  }

  rows: CashbookEntry[] = [];
  async create(data: CreateCashbookEntryData): Promise<CashbookEntry> {
    const row: CashbookEntry = {
      id: randomUUID(),
      ...data,
      reversesId: data.reversesId ?? null,
      reversalReason: data.reversalReason ?? null,
      createdAt: new Date(),
    };
    this.rows.push(row);
    return row;
  }
  async listForDepot(depotId: string, range: CashbookDateRange): Promise<CashbookEntry[]> {
    return this.rows.filter(
      (r) =>
        r.depotId === depotId &&
        (!range.from || r.occurredAt >= range.from) &&
        (!range.to || r.occurredAt < range.to),
    );
  }
}

class FakeCloses implements DailyCloseRepository {
  rows: DailyCloseRecord[] = [];
  /** What each close froze beside the record, by depot and day. */
  frozen = new Map<string, CloseDayData['closing']>();
  async find(depotId: string, businessDate: string) {
    return this.rows.find((r) => r.depotId === depotId && r.businessDate === businessDate) ?? null;
  }
  async findClosing(depotId: string, businessDate: string) {
    const row = await this.find(depotId, businessDate);
    const closing = this.frozen.get(`${depotId}#${businessDate}`);
    return row && closing?.report
      ? { report: closing.report, closedAt: row.closedAt, closedBy: row.closedBy, reopenedAt: row.reopenedAt }
      : null;
  }
  async stockCountsBefore() {
    return {};
  }
  async close({ closing, ...data }: CloseDayData) {
    this.frozen.set(`${data.depotId}#${data.businessDate}`, closing);
    const existing = await this.find(data.depotId, data.businessDate);
    const row: DailyCloseRecord = {
      id: existing?.id ?? randomUUID(),
      ...data,
      closedAt: new Date(),
      reopenedAt: null,
      reopenedBy: null,
    };
    this.rows = this.rows.filter((r) => r.id !== row.id).concat(row);
    return row;
  }
  async reopen(depotId: string, businessDate: string, reopenedBy: string) {
    const row = (await this.find(depotId, businessDate))!;
    row.reopenedAt = new Date();
    row.reopenedBy = reopenedBy;
    return row;
  }
  async listForDepotRange(depotId: string, fromDay: string, toDayExclusive: string) {
    return this.rows.filter(
      (r) =>
        r.depotId === depotId &&
        !r.reopenedAt &&
        r.businessDate >= fromDay &&
        r.businessDate < toDayExclusive,
    );
  }
}

/** Open cashier shifts, the one thing that can refuse a close. */
class FakeShifts {
  open: unknown[] = [];
  async listOpen() {
    return this.open;
  }
}

/** Which month (if any) currently seals a given day — the one thing a monthly close checks. */
class FakeMonthlySeal {
  /** Set to a businessMonth ('YYYY-MM') to make every day in it report sealed. */
  sealedMonth: string | null = null;
  async findSealing(_depotId: string, businessDate: string) {
    if (this.sealedMonth && businessDate.startsWith(this.sealedMonth)) {
      return { businessMonth: this.sealedMonth } as never;
    }
    return null;
  }
}

/**
 * The closing report as the closing service would compose it: only the figures a close is judged
 * on. `state` is what the day's sources say; the inputs are what the person closing typed.
 */
function fakeClosing() {
  const state = {
    /** Cash to hand in; null = a source behind the formula could not be read. */
    expectedIdr: 431_000 as number | null,
    /** 'closed' = both readings in; 'open' = morning only; 'none' = no meter read that day. */
    meter: 'closed' as 'closed' | 'open' | 'none',
  };
  const compose = jest.fn(async (depotId: string, date: string, inputs: ClosingInputs | null) => {
    const depositedIdr = inputs?.depositedCashIdr ?? null;
    return {
      version: 1,
      depotId,
      date,
      summary: { gallonsSold: 70, revenueIdr: 475_000 },
      meter: state.meter === 'none' ? null : { closingM3: state.meter === 'closed' ? 1356.092 : null },
      deposit: {
        expectedIdr: state.expectedIdr,
        depositedIdr,
        differenceIdr:
          depositedIdr !== null && state.expectedIdr !== null ? depositedIdr - state.expectedIdr : null,
      },
      note: inputs?.note ?? null,
    } as unknown as ClosingReport;
  });
  return { state, compose };
}

function make(cod = { depositedIdr: 500_000, expectedIdr: 520_000, settlements: 3 }) {
  const cashbook = new FakeCashbook();
  const closes = new FakeCloses();
  const shifts = new FakeShifts();
  const depots = new InMemoryDepotRepository();
  const monthlySeal = new FakeMonthlySeal();
  const closing = fakeClosing();
  const service = new DailyCloseService(
    closes,
    cashbook,
    shifts as never,
    depots as never,
    { depositedInWindow: async () => cod } as never,
    monthlySeal as never,
    { businessTimeZone: 'Asia/Jakarta' } as never,
    closing as never,
  );
  return { cashbook, closes, shifts, depots, monthlySeal, closing, service };
}

async function seedDepot(depots: InMemoryDepotRepository): Promise<string> {
  const depot = await depots.create({
    code: 'JKT-01',
    name: 'Depot Satu',
    address: 'Jl. Satu',
    city: 'Jakarta',
    province: 'DKI',
    ownershipType: OwnershipType.HKP,
  } as never);
  return depot.id;
}

const kepalaDepot = (depotId: string): AuthenticatedUser =>
  ({ sub: 'kd-1', role: 'KEPALA_DEPOT', phone: '0811', depotId }) as never;

describe('DailyCloseService', () => {
  /*
   * Audit F-034. A day closed before it happened froze an empty report, and the Closing screen then
   * served that sheet on the real day, so its sales were on no screen until head office reopened it.
   */
  describe('a day that has not started in WIB', () => {
    const at = (iso: string) => jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate'] });
    afterEach(() => jest.useRealTimers());

    it('is refused, and nothing is frozen', async () => {
      at('2026-12-31T16:30:00.000Z'); // 23:30 WIB on the 31st
      const { service, depots, closes } = make();
      const depotId = await seedDepot(depots);
      await expect(
        service.close(kepalaDepot(depotId), depotId, '2027-01-01', null),
      ).rejects.toThrow('Hari 2027-01-01 belum terjadi');
      expect(await closes.find(depotId, '2027-01-01')).toBeNull();
    });

    it('can be closed once WIB has reached it, though UTC has not', async () => {
      at('2026-12-31T17:30:00.000Z'); // 00:30 WIB on the 1st
      const { service, depots } = make();
      const depotId = await seedDepot(depots);
      await expect(
        service.close(kepalaDepot(depotId), depotId, '2027-01-01', null),
      ).resolves.toMatchObject({ businessDate: '2027-01-01' });
    });
  });

  /*
   * K-1. This is the THIRD time two "same day" windows have drifted apart in this repo, so
   * the lock matters more than the fix: the window a close freezes must be the window
   * order-service's `depotDaily` reports, and both are `dayStartUtc(day, tz)` to
   * `addLocalDays(.., 1, tz)` in the business timezone.
   *
   * A UTC window is 07:00 WIB to 07:00 WIB. The two edges below are the seven hours that
   * moved: without this, an early-morning counter sale is frozen into yesterday's books and
   * tomorrow's first hours into today's — and a close is SNAPSHOTTED, so the money total is
   * wrong for good, not until the next recompute.
   */
  it('freezes a WIB calendar day, edge to edge — not a UTC one', async () => {
    const { cashbook, service, depots } = make({
      depositedIdr: 0,
      expectedIdr: 0,
      settlements: 0,
    });
    const depotId = await seedDepot(depots);
    const post = (occurredAt: string, amountIdr: number) =>
      cashbook.create({
        depotId,
        direction: CashDirection.IN,
        category: 'KONTER',
        label: 'Tunai konter',
        amountIdr,
        occurredAt: new Date(occurredAt),
        sourceRef: null,
        actorId: 'kd-1',
      });

    await post('2026-08-03T17:00:00.000Z', 111_000); // 00:00 WIB on the 4th — counts
    await post('2026-08-04T16:59:00.000Z', 222_000); // 23:59 WIB on the 4th — counts
    await post('2026-08-03T16:59:00.000Z', 999_000); // 23:59 WIB on the 3rd — does not
    await post('2026-08-04T17:00:00.000Z', 888_000); // 00:00 WIB on the 5th — does not

    const closed = await service.close(kepalaDepot(depotId), depotId, DAY, null);
    expect(closed.cashInIdr).toBe(333_000);
  });

  it('counts a lower-case or padded konter category as konter, and skips a reversal row', async () => {
    const { cashbook, service, depots } = make();
    const depotId = await seedDepot(depots);
    const at = new Date(`${DAY}T03:00:00.000Z`);
    const post = (category: string, amountIdr: number, reversesId?: string) =>
      cashbook.create({
        depotId,
        direction: CashDirection.IN,
        category,
        label: 'Tunai konter',
        amountIdr,
        occurredAt: at,
        sourceRef: null,
        actorId: 'kd-1',
        ...(reversesId ? { reversesId } : {}),
      } as never);
    await post('konter', 100_000);
    await post(' Konter ', 50_000);
    await post('KONTER', 7_000, 'orig-1');

    const closed = await service.close(kepalaDepot(depotId), depotId, DAY, null);
    expect(closed.konterIdr).toBe(150_000);
  });

  it('drops a konter entry that was reversed, and ignores an unrelated reversal', async () => {
    const { cashbook, service, depots } = make();
    const depotId = await seedDepot(depots);
    const at = new Date(`${DAY}T03:00:00.000Z`);
    const base = { depotId, label: 'x', occurredAt: at, sourceRef: null, actorId: 'kd-1' };
    const cancelled = await cashbook.create({
      ...base,
      direction: CashDirection.IN,
      category: 'KONTER',
      amountIdr: 100_000,
    });
    await cashbook.create({
      ...base,
      direction: CashDirection.OUT,
      category: 'KONTER',
      amountIdr: 100_000,
      reversesId: cancelled.id,
    } as never);
    await cashbook.create({
      ...base,
      direction: CashDirection.OUT,
      category: 'PO',
      amountIdr: 5_000,
      reversesId: 'some-other-row',
    } as never);
    const closed = await service.close(kepalaDepot(depotId), depotId, DAY, null);
    expect(closed.konterIdr).toBe(0);
  });

  it('adds up both halves of the day: counter cash from the cashbook, COD from delivery', async () => {
    const { cashbook, service, depots } = make();
    const depotId = await seedDepot(depots);
    const at = new Date(`${DAY}T03:00:00.000Z`);
    await cashbook.create({
      depotId,
      direction: CashDirection.IN,
      category: 'KONTER',
      label: 'Tunai konter',
      amountIdr: 300_000,
      occurredAt: at,
      sourceRef: null,
      actorId: 'kd-1',
    });
    await cashbook.create({
      depotId,
      direction: CashDirection.OUT,
      category: 'PO',
      label: 'Beli tutup galon',
      amountIdr: 50_000,
      occurredAt: at,
      sourceRef: null,
      actorId: 'kd-1',
    });

    const closed = await service.close(kepalaDepot(depotId), depotId, DAY, 'sudah dihitung');

    expect(closed).toMatchObject({
      businessDate: DAY,
      cashInIdr: 300_000,
      cashOutIdr: 50_000,
      konterIdr: 300_000,
      // Courier money the counter never saw — the half that used to be missing entirely.
      codDepositedIdr: 500_000,
      codExpectedIdr: 520_000,
      note: 'sudah dihitung',
    });
  });

  // The counter is still taking money into a day somebody is calling finished.
  it('refuses to close while a cashier shift is still open', async () => {
    const { shifts, service, depots } = make();
    const depotId = await seedDepot(depots);
    shifts.open = [{ id: 'shift-1' }];

    await expect(service.close(kepalaDepot(depotId), depotId, DAY, null)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('refuses to close the same day twice', async () => {
    const { service, depots } = make();
    const depotId = await seedDepot(depots);
    await service.close(kepalaDepot(depotId), depotId, DAY, null);

    await expect(service.close(kepalaDepot(depotId), depotId, DAY, null)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  // Money that arrives after the book is shut still exists. Reporting it beats refusing it:
  // a rejected entry means cash in a drawer with no record at all.
  it('counts entries that arrive after the close instead of hiding them', async () => {
    const { cashbook, service, depots } = make();
    const depotId = await seedDepot(depots);
    await service.close(kepalaDepot(depotId), depotId, DAY, null);

    const late = await cashbook.create({
      depotId,
      direction: CashDirection.IN,
      category: 'COD',
      label: 'Setoran kurir telat',
      occurredAt: new Date(`${DAY}T14:00:00.000Z`), // 21:00 WIB — inside the closed day
      amountIdr: 75_000,
      sourceRef: null,
      actorId: 'kd-1',
    });
    // A late payment OUT nets against the late money in — the figure reported is the
    // change to the day's total, not the gross of whatever arrived afterwards.
    const lateOut = await cashbook.create({
      depotId,
      direction: CashDirection.OUT,
      category: 'PO',
      label: 'Bayar galon telat',
      occurredAt: new Date(`${DAY}T14:30:00.000Z`),
      amountIdr: 25_000,
      sourceRef: null,
      actorId: 'kd-1',
    });
    cashbook.rows.find((r) => r.id === lateOut.id)!.createdAt = new Date(Date.now() + 60_000);
    // Recorded a minute after the book was shut; the fake would otherwise stamp both in
    // the same millisecond, which never happens with a human in the loop.
    cashbook.rows.find((r) => r.id === late.id)!.createdAt = new Date(Date.now() + 60_000);

    const view = await service.get(kepalaDepot(depotId), depotId, DAY);
    expect(view.lateEntries).toBe(2);
    expect(view.lateAmountIdr).toBe(50_000);
  });

  it('reports an unclosed day as unclosed rather than failing', async () => {
    const { service, depots } = make();
    const depotId = await seedDepot(depots);

    await expect(service.get(kepalaDepot(depotId), depotId, DAY)).resolves.toEqual({
      close: null,
      lateEntries: 0,
      lateAmountIdr: 0,
    });
  });

  // Reopening keeps the row and marks it — who reopened it is the question people ask.
  it('reopens a closed day, and lets it be closed again with fresh numbers', async () => {
    const { service, depots, closes } = make();
    const depotId = await seedDepot(depots);
    await service.close(kepalaDepot(depotId), depotId, DAY, null);

    const reopened = await service.reopen(depotId, DAY, 'hq-1');
    expect(reopened.reopenedBy).toBe('hq-1');
    expect(reopened.reopenedAt).toBeInstanceOf(Date);

    const reclosed = await service.close(kepalaDepot(depotId), depotId, DAY, 'dihitung ulang');
    expect(reclosed.reopenedAt).toBeNull();
    expect(closes.rows).toHaveLength(1); // one day, one row
  });

  it('refuses to reopen a day nobody closed', async () => {
    const { service, depots } = make();
    const depotId = await seedDepot(depots);

    await expect(service.reopen(depotId, DAY, 'hq-1')).rejects.toBeInstanceOf(BadRequestException);
  });

  // #17: a sealed month locks the days inside it — otherwise HQ's monthly sign-off could go
  // stale the moment one of its days quietly changed underneath it.
  describe('month seal', () => {
    it('refuses to reopen a closed day whose month is sealed', async () => {
      const { service, depots, monthlySeal } = make();
      const depotId = await seedDepot(depots);
      await service.close(kepalaDepot(depotId), depotId, DAY, null);
      monthlySeal.sealedMonth = DAY.slice(0, 7);

      await expect(service.reopen(depotId, DAY, 'hq-1')).rejects.toThrow(
        /Bulan 2026-08 sudah ditutup/,
      );
    });

    it('a sealed OTHER month does not block this one', async () => {
      const { service, depots, monthlySeal } = make();
      const depotId = await seedDepot(depots);
      await service.close(kepalaDepot(depotId), depotId, DAY, null);
      monthlySeal.sealedMonth = '2026-07';

      await expect(service.reopen(depotId, DAY, 'hq-1')).resolves.toMatchObject({
        reopenedBy: 'hq-1',
      });
    });

    it('refuses to close a day inside a sealed month', async () => {
      const { service, depots, monthlySeal } = make();
      const depotId = await seedDepot(depots);
      monthlySeal.sealedMonth = DAY.slice(0, 7);

      await expect(service.close(kepalaDepot(depotId), depotId, DAY, null)).rejects.toThrow(
        /Bulan 2026-08 sudah ditutup/,
      );
    });
  });
});

/* The refusal paths of the close, and the reopen's idempotence. */
describe('DailyCloseService guards', () => {
  it('refuses a date that is not a date at all', async () => {
    const { service, depots } = make();
    const depotId = await seedDepot(depots);
    await expect(
      service.close(kepalaDepot(depotId), depotId, 'kemarin', null),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a depot that does not exist', async () => {
    const { service } = make();
    await expect(
      service.close(
        { sub: 'hq', role: 'SUPER_ADMIN', phone: '0822' } as never,
        '99999999-9999-4999-8999-999999999999',
        DAY,
        null,
      ),
    ).rejects.toBeTruthy();
  });

  // Reopening a day that is already reopened is a no-op, not a second reopen: the marker
  // records WHO first reopened it, and overwriting that loses the answer.
  it('returns an already-reopened day untouched', async () => {
    const { service, depots } = make();
    const depotId = await seedDepot(depots);
    await service.close(kepalaDepot(depotId), depotId, DAY, null);
    const first = await service.reopen(depotId, DAY, 'hq-1');
    const second = await service.reopen(depotId, DAY, 'hq-2');
    expect(second.reopenedBy).toBe(first.reopenedBy);
  });
});

/*
 * The closing report rides on the close (spec 2026-12-30-closing-report-design.md). A close from
 * the closing screen carries what was typed and is held to three rules; a close from an app build
 * that predates the screen carries nothing and must go through exactly as it always did.
 */
describe('DailyCloseService.close and the closing report', () => {
  const typed = (depositedCashIdr: number) => ({
    depositedCashIdr,
    stock: [{ item: 'GALON_KOSONG' as const, counted: 23 }, { item: 'TUTUP' as const, received: 500 }],
  });
  const key = (depotId: string) => `${depotId}#${DAY}`;

  it('freezes the report it composed, with what was typed, beside the close', async () => {
    const { service, depots, closes, closing } = make();
    const depotId = await seedDepot(depots);

    await service.close(kepalaDepot(depotId), depotId, DAY, '  Uang pas  ', typed(431_000));

    expect(closing.compose).toHaveBeenCalledWith(depotId, DAY, {
      depositedCashIdr: 431_000,
      // A figure left blank on the screen is "not counted", never zero.
      stock: [
        { item: 'GALON_KOSONG', counted: 23, received: null },
        { item: 'TUTUP', counted: null, received: 500 },
      ],
      note: 'Uang pas',
    });
    const frozen = closes.frozen.get(key(depotId));
    expect(frozen).toMatchObject({ expectedDepositIdr: 431_000, depositedCashIdr: 431_000 });
    expect(frozen?.report).toMatchObject({ depotId, date: DAY, note: 'Uang pas' });
    expect((await closes.find(depotId, DAY))?.note).toBe('Uang pas');
    // The record the other screens read does not carry the report.
    expect(await closes.find(depotId, DAY)).not.toHaveProperty('closing');
  });

  it('refuses a difference with no reason, and takes one that explains it', async () => {
    const { service, depots, closes } = make();
    const depotId = await seedDepot(depots);
    const user = kepalaDepot(depotId);

    for (const note of [null, '', '   ', 'ok']) {
      await expect(service.close(user, depotId, DAY, note, typed(322_000))).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
    expect(closes.rows).toHaveLength(0);
    expect(closes.frozen.size).toBe(0);

    await service.close(user, depotId, DAY, 'Kasbon belum diajukan', typed(322_000));
    expect(closes.frozen.get(key(depotId))).toMatchObject({
      expectedDepositIdr: 431_000,
      depositedCashIdr: 322_000,
    });
  });

  /*
   * The screen reads the day, the person types, and the close arrives later. What is frozen is
   * the sheet composed when it arrives: if the cash to hand in moved in between (a late sale, a
   * bon just approved), the person would sign a difference they never saw. The screen sends the
   * figure it showed, and a close against another figure is refused.
   */
  it('refuses a close made against a cash figure that has since moved, and writes nothing', async () => {
    const { service, depots, closes } = make();
    const depotId = await seedDepot(depots);
    const user = kepalaDepot(depotId);
    // The screen showed 401.000 to hand in; the sheet composed now says 431.000.
    await expect(
      service.close(user, depotId, DAY, 'Sudah dihitung dua kali', { ...typed(401_000), seenExpectedIdr: 401_000 }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      service.close(user, depotId, DAY, null, { ...typed(431_000), seenExpectedIdr: 0 }),
    ).rejects.toThrow('berubah sejak layar ini dibuka');
    expect(closes.rows).toHaveLength(0);
    expect(closes.frozen.size).toBe(0);
  });

  it('closes when the figure the screen showed is still the figure, and when a client sends none', async () => {
    const first = make();
    const a = await seedDepot(first.depots);
    await first.service.close(kepalaDepot(a), a, DAY, null, { ...typed(431_000), seenExpectedIdr: 431_000 });
    expect(first.closes.rows).toHaveLength(1);

    for (const seenExpectedIdr of [undefined, null]) {
      const { service, depots, closes } = make();
      const depotId = await seedDepot(depots);
      await service.close(kepalaDepot(depotId), depotId, DAY, null, { ...typed(431_000), seenExpectedIdr });
      expect(closes.rows).toHaveLength(1);
    }
  });

  // An unreadable figure is its own refusal: nothing the screen saw can be compared with it.
  it('still answers 503 for an unreadable figure whatever the screen says it saw', async () => {
    const { service, depots, closing } = make();
    const depotId = await seedDepot(depots);
    closing.state.expectedIdr = null;
    await expect(
      service.close(kepalaDepot(depotId), depotId, DAY, null, { ...typed(431_000), seenExpectedIdr: 431_000 }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('asks for no reason when the cash handed in is exactly the cash owed', async () => {
    const { service, depots, closes } = make();
    const depotId = await seedDepot(depots);
    await service.close(kepalaDepot(depotId), depotId, DAY, null, typed(431_000));
    expect(closes.rows).toHaveLength(1);
  });

  // Closing now would freeze "unknown" where the depot's cash should be.
  it('refuses with 503, writing nothing, when the cash to hand in could not be worked out', async () => {
    const { service, depots, closes, closing } = make();
    const depotId = await seedDepot(depots);
    closing.state.expectedIdr = null;
    await expect(
      service.close(kepalaDepot(depotId), depotId, DAY, 'catatan', typed(431_000)),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(closes.rows).toHaveLength(0);
  });

  it('refuses while the morning meter was read and the evening one was not, but not a depot with no meter', async () => {
    const { service, depots, closes, closing } = make();
    const depotId = await seedDepot(depots);
    const user = kepalaDepot(depotId);

    closing.state.meter = 'open';
    await expect(service.close(user, depotId, DAY, null, typed(431_000))).rejects.toThrow('meter malam');
    expect(closes.rows).toHaveLength(0);

    closing.state.meter = 'none';
    await service.close(user, depotId, DAY, null, typed(431_000));
    expect(closes.rows).toHaveLength(1);
  });

  /*
   * An app build from before the closing screen sends { businessDate, note } and nothing else.
   * None of the three rules applies to it: a depot must never be locked out of closing by a
   * phone that has not updated. Its report says the inputs were not entered.
   */
  it('lets a close with no inputs through whatever the report says, and still freezes the report', async () => {
    const { service, depots, closes, closing } = make();
    const depotId = await seedDepot(depots);
    closing.state.expectedIdr = null;
    closing.state.meter = 'open';

    await service.close(kepalaDepot(depotId), depotId, DAY, null);

    expect(closing.compose).toHaveBeenCalledWith(depotId, DAY, { depositedCashIdr: null, stock: [], note: null });
    expect(closes.rows).toHaveLength(1);
    expect(closes.frozen.get(key(depotId))).toMatchObject({ expectedDepositIdr: null, depositedCashIdr: null });
  });

  /*
   * The report is new; closing a day is not. Whatever goes wrong while the sheet is composed, a
   * depot on an older app build still closes its day, as it did before the report existed. The
   * day then has no sheet, and the reason is in the log.
   */
  it('closes a day sent without inputs even when the report cannot be composed', async () => {
    const { service, depots, closes, closing } = make();
    const depotId = await seedDepot(depots);
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    closing.compose.mockRejectedValueOnce(new Error('relation does not exist'));

    const record = await service.close(kepalaDepot(depotId), depotId, DAY, 'catatan');

    expect(record).toMatchObject({ depotId, businessDate: DAY, note: 'catatan', reopenedAt: null });
    expect(closes.rows).toHaveLength(1);
    expect(closes.frozen.get(key(depotId))).toEqual({ expectedDepositIdr: null, depositedCashIdr: null, report: null });
    expect(await closes.findClosing(depotId, DAY)).toBeNull();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('relation does not exist'));
    logged.mockRestore();
  });

  // With inputs the sheet is what is being signed off: without it there is nothing to sign.
  it('does not close a day sent with inputs when the report cannot be composed', async () => {
    const { service, depots, closes, closing } = make();
    const depotId = await seedDepot(depots);
    closing.compose.mockRejectedValueOnce(new Error('relation does not exist'));
    await expect(
      service.close(kepalaDepot(depotId), depotId, DAY, null, typed(431_000)),
    ).rejects.toThrow('relation does not exist');
    expect(closes.rows).toHaveLength(0);
    expect(closes.frozen.size).toBe(0);
  });

  it('replaces the frozen report when a reopened day is closed again', async () => {
    const { service, depots, closes } = make();
    const depotId = await seedDepot(depots);
    const user = kepalaDepot(depotId);
    await service.close(user, depotId, DAY, 'Kurang karena kasbon', typed(322_000));
    await service.reopen(depotId, DAY, 'hq-1');
    await service.close(user, depotId, DAY, null, typed(431_000));
    expect(closes.rows).toHaveLength(1);
    expect(closes.frozen.get(key(depotId))).toMatchObject({ depositedCashIdr: 431_000 });
  });

  // The next close replaces the frozen sheet, so the two cash figures it signed off go into the
  // audit trail at the moment the day is reopened: afterwards they are nowhere else.
  it('hands the audit trail the cash figures of the sheet a reopen is about to let go', async () => {
    const { service, depots } = make();
    const depotId = await seedDepot(depots);
    await service.close(kepalaDepot(depotId), depotId, DAY, 'Kurang karena kasbon', typed(322_000));

    const store: AuditBeforeStore = {};
    await auditBeforeStorage.run(store, () => service.reopen(depotId, DAY, 'hq-1'));
    expect(store.before).toMatchObject({
      closedBy: 'kd-1',
      expectedDepositIdr: 431_000,
      depositedCashIdr: 322_000,
    });
  });

  it('reopens a day closed before the report existed, with no sheet figures to hand over', async () => {
    const { service, depots, closes } = make();
    const depotId = await seedDepot(depots);
    await service.close(kepalaDepot(depotId), depotId, DAY, null);
    closes.frozen.clear();

    const store: AuditBeforeStore = {};
    await auditBeforeStorage.run(store, () => service.reopen(depotId, DAY, 'hq-1'));
    expect(store.before).toMatchObject({ expectedDepositIdr: null, depositedCashIdr: null });
  });

  // Not reachable from the screen, which cannot send inputs without the cash; a request made by
  // hand must not close a day as "with inputs" and no cash figure.
  it('refuses inputs that carry no cash figure', async () => {
    const { service, depots, closes } = make();
    const depotId = await seedDepot(depots);
    await expect(
      service.close(kepalaDepot(depotId), depotId, DAY, 'catatan alasan', [] as never),
    ).rejects.toThrow('Uang yang disetor belum diisi');
    expect(closes.rows).toHaveLength(0);
  });
});

// The notice is news about a close that is already written: nothing about it may fail or slow one.
describe('DailyCloseService.close and its notice', () => {
  async function withNotifier(closed: (...args: unknown[]) => unknown) {
    const made = make();
    const depotId = await seedDepot(made.depots);
    const notifier = { closed: jest.fn(closed), notClosed: jest.fn() };
    const service = new DailyCloseService(
      made.closes,
      made.cashbook,
      made.shifts as never,
      made.depots as never,
      { depositedInWindow: async () => ({ depositedIdr: 0, expectedIdr: 0, settlements: 0 }) } as never,
      made.monthlySeal as never,
      { businessTimeZone: 'Asia/Jakarta' } as never,
      made.closing as never,
      notifier as never,
    );
    const close = () =>
      service.close(kepalaDepot(depotId), depotId, DAY, 'Kasbon belum diajukan', {
        depositedCashIdr: 322_000,
        stock: [],
      });
    return { ...made, depotId, notifier, close, service };
  }
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  it('tells of the close with the figures of the report it froze', async () => {
    const { close, notifier, depotId } = await withNotifier(async () => true);
    const record = await close();
    await settled();
    expect(notifier.closed).toHaveBeenCalledWith({
      depotId,
      depotName: 'Depot Satu',
      date: DAY,
      closedAt: record.closedAt.toISOString(),
      gallons: 70,
      revenueIdr: 475_000,
      expectedIdr: 431_000,
      depositedIdr: 322_000,
    });
  });

  it.each([
    ['rejects', async () => Promise.reject(new Error('crm down'))],
    [
      'throws',
      () => {
        throw new Error('crm down');
      },
    ],
    ['never answers', () => new Promise(() => undefined)],
  ])('keeps the close when the notifier %s', async (_how, closed) => {
    const { close, closes, notifier, depotId } = await withNotifier(closed);
    await expect(close()).resolves.toMatchObject({ depotId });
    await settled();
    expect(notifier.closed).toHaveBeenCalledTimes(1);
    expect(closes.rows).toHaveLength(1);
  });

  // Days are closed in the evening, when a deploy may be restarting crm. A notice it did not take
  // is sent again after a minute and after five more, then given up; one it took is sent once.
  describe('when crm does not take the notice', () => {
    beforeEach(() => jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }));
    afterEach(() => jest.useRealTimers());
    const after = async (ms: number) => {
      jest.advanceTimersByTime(ms);
      await settled();
    };

    it('sends it again after a minute, and stops as soon as it is taken', async () => {
      const answers = [false, true];
      const { close, notifier } = await withNotifier(async () => answers.shift());
      await close();
      await settled();
      expect(notifier.closed).toHaveBeenCalledTimes(1);
      await after(59_000);
      expect(notifier.closed).toHaveBeenCalledTimes(1);
      await after(1_000);
      expect(notifier.closed).toHaveBeenCalledTimes(2);
      // the same notice, so crm's dedupe key is the same
      expect(notifier.closed.mock.calls[1]).toEqual(notifier.closed.mock.calls[0]);
      await after(600_000);
      expect(notifier.closed).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('tries twice more and then lets it go', async () => {
      const { close, notifier } = await withNotifier(async () => false);
      await close();
      await settled();
      await after(60_000);
      expect(notifier.closed).toHaveBeenCalledTimes(2);
      await after(299_000);
      expect(notifier.closed).toHaveBeenCalledTimes(2);
      await after(1_000);
      expect(notifier.closed).toHaveBeenCalledTimes(3);
      await after(3_600_000);
      expect(notifier.closed).toHaveBeenCalledTimes(3);
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  // An older app's close whose report could not be composed has no sheet; the depot's people are
  // told all the same, with the figures unknown.
  it('tells of a day closed without a sheet, with its figures unknown', async () => {
    const { service, closing, notifier, depotId } = await withNotifier(async () => true);
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    closing.compose.mockRejectedValueOnce(new Error('report unavailable'));
    const record = await service.close(kepalaDepot(depotId), depotId, DAY, null);
    await settled();
    expect(notifier.closed).toHaveBeenCalledWith({
      depotId,
      depotName: 'Depot Satu',
      date: DAY,
      closedAt: record.closedAt.toISOString(),
      gallons: null,
      revenueIdr: null,
      expectedIdr: null,
      depositedIdr: null,
    });
    logged.mockRestore();
  });

  it('tells nobody of a close that was refused', async () => {
    const { close, closing, notifier } = await withNotifier(async () => true);
    closing.state.expectedIdr = null;
    await expect(close()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await settled();
    expect(notifier.closed).not.toHaveBeenCalled();
  });
});
