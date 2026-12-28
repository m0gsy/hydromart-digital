import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import {
  Attendance,
  AttendanceStatus,
  Employee,
  FaceEmbedding,
  Prisma,
} from '../../prisma/generated/client';
import { HrConfigService } from '../../src/config/hr-config.service';
import { AttendanceService, FacePunch } from '../../src/application/services/attendance.service';
import {
  AttendanceRepository,
  CheckOutPatch,
  CreateAttendanceInput,
} from '../../src/application/ports/attendance.repository';
import { FaceVerifier } from '../../src/application/ports/face-verifier.port';
import { FaceEmbeddingRepository } from '../../src/application/ports/face-embedding.repository';
import { EmployeeRepository } from '../../src/application/ports/employee.repository';

const user: AuthenticatedUser = {
  sub: 'auth-1',
  role: 'STAFF_DEPOT' as never,
  phone: '08',
  depotId: 'd1',
};
const hr: AuthenticatedUser = { sub: 'hr-1', role: 'HR' as never, phone: '08', depotId: null };

// 08:10 / 08:30 / 16:10 Asia/Jakarta (UTC+7).
const AT_0810 = new Date('2026-07-24T01:10:00Z');
const AT_0830 = new Date('2026-07-24T01:30:00Z');
const AT_1610 = new Date('2026-07-24T09:10:00Z');

function punchAt(capturedAt?: Date): FacePunch {
  return {
    image: Buffer.from('x'),
    photoUrl: null,
    lat: -6.2,
    lng: 106.8,
    capturedAt: capturedAt ?? null,
  };
}

class FakeAtt implements AttendanceRepository {
  async countPunches(): Promise<number> {
    return 0;
  }
  async countPendingOlderThan(): Promise<number> {
    return 0;
  }
  // HR-4: the retention sweep reads then clears; these fakes hold no photos.
  async photosBefore(): Promise<string[]> {
    return [];
  }
  async clearPhotosBefore(): Promise<number> {
    return 0;
  }

  // CA-1-24: the correction trail is readable now; this fake holds none.
  async listAdjustments(): Promise<never[]> {
    return [];
  }
  row: Attendance | null = null;
  created?: CreateAttendanceInput;
  patched?: CheckOutPatch;
  statusPatch?: AttendanceStatus;
  adjustments: { reason: string; approvedBy: string | null; after: unknown }[] = [];
  async findByEmployeeAndDate(): Promise<Attendance | null> {
    return this.row;
  }
  async findById(): Promise<Attendance | null> {
    return this.row;
  }
  async upsertManual(): Promise<Attendance> {
    return this.row as Attendance;
  }
  async recordAdjustment(data: {
    reason: string;
    approvedBy: string | null;
    after: unknown;
  }): Promise<void> {
    this.adjustments.push(data);
  }
  async summary() {
    return { presentDays: 0, lateDays: 0, leaveDays: 0, pendingDays: 0 };
  }
  async summaryMany() {
    return new Map();
  }
  async listWorkedMinutes() {
    return [];
  }
  async create(input: CreateAttendanceInput): Promise<Attendance> {
    this.created = input;
    this.row = { id: 'a1', ...input } as unknown as Attendance;
    return this.row;
  }
  async patchCheckOut(_id: string, patch: CheckOutPatch): Promise<Attendance | null> {
    this.patched = patch;
    this.row = { ...(this.row as Attendance), ...patch };
    return this.row;
  }
  async noteIntegrity(): Promise<void> {}
  async patchStatus(_id: string, status: AttendanceStatus): Promise<Attendance> {
    this.statusPatch = status;
    this.row = { ...(this.row as Attendance), status };
    return this.row;
  }
  summaryByDepot(): Promise<never[]> {
    return Promise.resolve([]);
  }

  async list() {
    const rows = this.row ? [{ ...this.row, employeeName: null }] : [];
    return { rows, total: rows.length };
  }
}

function make(
  opts: {
    att?: FakeAtt;
    autoAcceptMinutes?: number;
    maxAgeHours?: number;
    storage?: { put: () => Promise<{ url: string; key: string }> };
    verify?: FaceVerifier['verify'];
    /** What the employee lookup by id answers: fields to override, or null = no such employee. */
    person?: Partial<Employee> | null;
    /** HR-2: HR_MAX_SHIFT_HOURS, the longest shift paid as one (production default 18). */
    maxShiftHours?: number;
    /** Where the notices HR's decisions raise go; absent, none are filed. */
    notify?: (
      event: string,
      phone: string,
      vars: Record<string, string>,
      subjectId: string | null,
      depotId?: string | null,
      dedupeKey?: string,
    ) => Promise<void>;
  } = {},
) {
  const att = opts.att ?? new FakeAtt();
  const config = {
    timeZone: 'Asia/Jakarta',
    workStartTime: () => '08:00',
    lateToleranceMinutes: () => 15,
    geofence: () => ({ lat: null, lng: null, radiusM: 0 }),
    offlineAutoAcceptMinutes: () => opts.autoAcceptMinutes ?? 10,
    offlineMaxAgeHours: () => opts.maxAgeHours ?? 24,
    maxShiftHours: opts.maxShiftHours ?? 18,
  } as unknown as HrConfigService;
  const faces: FaceEmbeddingRepository = {
    create: async () => ({}) as FaceEmbedding,
    listActiveByEmployee: async () => [{ vector: [1, 0] } as FaceEmbedding],
    countActiveByEmployee: async () => 1,
    listActiveWithoutLocalTemplate: async () => [],
    setVectorIfActive: async () => true,
    listActiveVectorsExcept: async () => [],
    deactivateForEmployee: async () => {},
    deleteForEmployee: async () => [],
  };
  const verifier: FaceVerifier = {
    enroll: async () => ({ vector: [1, 0], quality: 1 }),
    verify: opts.verify ?? (async () => ({ score: 0.9, matched: true })),
  };
  const employees = {
    findByAuthSubjectId: async () => ({ id: 'e1', depotId: 'd1', status: 'ACTIVE' }) as Employee,
    findById: async () =>
      opts.person === null
        ? null
        : ({ id: 'e1', depotId: 'd1', status: 'ACTIVE', ...opts.person } as Employee),
  } as unknown as EmployeeRepository;
  return {
    att,
    svc: new AttendanceService(
      att,
      verifier,
      faces,
      employees,
      config,
      opts.storage as never,
      undefined,
      undefined,
      undefined,
      opts.notify ? ({ notify: opts.notify } as never) : undefined,
    ),
  };
}

/*
 * Face plan §4.14. The stored check-in is min(capturedAt, server time), so when the phone's clock
 * runs ahead a replay could not recognise its own punch from it: the retry of a punch that HAD
 * landed was told "Sudah check-in hari ini" (400), the phone marked it failed, and the face check
 * before that spent a NEO hit. The raw capturedAt is kept now and checked before the face.
 */
describe('a replay is recognised before the face is checked', () => {
  const AT_1700 = new Date('2026-07-24T10:00:00.000Z');

  it('answers the replay of a check-in whose phone clock ran ahead with the stored row, asking NEO nothing', async () => {
    const verify = jest.fn(async () => ({ score: 0.9, matched: true }));
    const { att, svc } = make({ verify });
    const ahead = new Date(AT_0810.getTime() + 3 * 60_000);
    await svc.checkIn(user, punchAt(ahead), AT_0810);
    expect(att.created).toMatchObject({ checkInAt: AT_0810, checkInClientAt: ahead });
    verify.mockClear();

    const replay = await svc.checkIn(user, punchAt(ahead), new Date(AT_0810.getTime() + 60_000));
    expect(replay.id).toBe('a1');
    expect(verify).not.toHaveBeenCalled();
  });

  it('refuses a second check-in that is not a replay (another capturedAt) before the face costs a hit', async () => {
    const verify = jest.fn(async () => ({ score: 0.9, matched: true }));
    const { svc } = make({ verify });
    await svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 60_000));
    verify.mockClear();
    await expect(
      svc.checkIn(user, punchAt(new Date(AT_0810.getTime() + 30_000)), new Date(AT_0810.getTime() + 90_000)),
    ).rejects.toThrow('Sudah check-in hari ini');
    expect(verify).not.toHaveBeenCalled();
  });

  it('does not take another punch that clamps to the same instant for the replay, once the row kept its client time', async () => {
    const { svc } = make();
    // Two different phones-ahead punches both clamp to the server time they arrive at.
    await svc.checkIn(user, punchAt(new Date(AT_0810.getTime() + 3 * 60_000)), AT_0810);
    await expect(
      svc.checkIn(user, punchAt(new Date(AT_0810.getTime() + 7 * 60_000)), AT_0810),
    ).rejects.toThrow('Sudah check-in hari ini');
  });

  it('refuses a punch past the offline age limit, and a check-out with no check-in, before the face', async () => {
    const verify = jest.fn(async () => ({ score: 0.9, matched: true }));
    const { svc } = make({ verify, maxAgeHours: 24 });
    await expect(
      svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 72 * 3_600_000)),
    ).rejects.toThrow(BadRequestException);
    await expect(svc.checkOut(user, punchAt(), AT_1700)).rejects.toThrow('Belum check-in hari ini');
    expect(verify).not.toHaveBeenCalled();
  });

  it('answers the replay of a night-shift check-out that closed yesterday’s row, asking NEO nothing', async () => {
    const verify = jest.fn(async () => ({ score: 0.9, matched: true }));
    const sent = new Date('2026-07-24T17:30:00.000Z'); // 00:30 WIB on the 25th
    class NightShift extends FakeAtt {
      async findByEmployeeAndDate(): Promise<Attendance | null> {
        return null; // no row on the 25th
      }
      async list() {
        const row = { id: 'n1', checkInAt: AT_1700, checkOutAt: sent, checkOutClientAt: sent, employeeName: null };
        return { rows: [row as unknown as Attendance & { employeeName: null }], total: 1 };
      }
    }
    const { svc } = make({ att: new NightShift(), verify });
    await expect(
      svc.checkOut(user, punchAt(sent), new Date(sent.getTime() + 60_000)),
    ).resolves.toMatchObject({ id: 'n1' });
    expect(verify).not.toHaveBeenCalled();
  });

  it('answers the replay of a check-out whose phone clock ran ahead with the stored row, asking NEO nothing', async () => {
    const verify = jest.fn(async () => ({ score: 0.9, matched: true }));
    const { att, svc } = make({ verify });
    await svc.checkIn(user, punchAt(), AT_0810);
    const ahead = new Date(AT_1700.getTime() + 4 * 60_000);
    await svc.checkOut(user, punchAt(ahead), AT_1700);
    expect(att.patched).toMatchObject({ checkOutAt: AT_1700, checkOutClientAt: ahead });
    verify.mockClear();

    const replay = await svc.checkOut(user, punchAt(ahead), new Date(AT_1700.getTime() + 60_000));
    expect(replay.checkOutAt).toEqual(AT_1700);
    expect(verify).not.toHaveBeenCalled();
  });

  /*
   * The twin in flight: two sends of one check-out both pass the replay check (the row is still
   * open), and the first closes it while the second is at the face engine. The second then finds
   * the row closed by ITSELF and is answered as the replay it is, not with a 400.
   */
  class ClosedWhileChecking extends FakeAtt {
    constructor(private readonly closed: Partial<Attendance>) {
      super();
    }
    async findByEmployeeAndDate(): Promise<Attendance | null> {
      // What this request read before its face check: the row, still open.
      return { id: 'a1', checkInAt: AT_0810, checkOutAt: null } as unknown as Attendance;
    }
    async patchCheckOut(): Promise<Attendance | null> {
      return null; // the twin closed it first; the close only writes an open row
    }
    async findById(): Promise<Attendance | null> {
      return { id: 'a1', checkInAt: AT_0810, ...this.closed } as Attendance;
    }
  }

  it('answers a twin check-out that closed the row during its face check, and drops the frame it stored', async () => {
    const sent = new Date(AT_1700.getTime() + 4 * 60_000);
    const att = new ClosedWhileChecking({ checkOutAt: AT_1700, checkOutClientAt: sent });
    const removed: string[] = [];
    const storage = {
      put: async () => ({ url: 'u', key: 'hr/attendance/twin.jpg' }),
      remove: async (key: string) => {
        removed.push(key);
      },
    };
    const { svc } = make({ att, storage: storage as never });
    await expect(svc.checkOut(user, punchAt(sent), new Date(AT_1700.getTime() + 60_000))).resolves.toMatchObject({
      checkOutAt: AT_1700,
    });
    expect(removed).toEqual(['hr/attendance/twin.jpg']);
  });

  it('answers it by the stored instant for a row written before the client time was kept', async () => {
    const att = new ClosedWhileChecking({ checkOutAt: AT_1700, checkOutClientAt: null });
    const { svc } = make({ att });
    await expect(svc.checkOut(user, punchAt(AT_1700), new Date(AT_1700.getTime() + 60_000))).resolves.toMatchObject({
      checkOutAt: AT_1700,
    });
  });

  it('still answers the twin when dropping its stray frame fails', async () => {
    const sent = new Date(AT_1700.getTime() + 4 * 60_000);
    const att = new ClosedWhileChecking({ checkOutAt: AT_1700, checkOutClientAt: sent });
    const storage = {
      put: async () => ({ url: 'u', key: 'hr/attendance/twin2.jpg' }),
      remove: async () => {
        throw new Error('AccessDenied');
      },
    };
    const { svc } = make({ att, storage: storage as never });
    await expect(svc.checkOut(user, punchAt(sent), new Date(AT_1700.getTime() + 60_000))).resolves.toMatchObject({
      checkOutAt: AT_1700,
    });
  });

  it('still refuses a second live check-out (400)', async () => {
    const att = new ClosedWhileChecking({ checkOutAt: AT_1700, checkOutClientAt: null });
    const { svc } = make({ att });
    await expect(svc.checkOut(user, punchAt(), new Date(AT_1700.getTime() + 60_000))).rejects.toThrow(
      'Sudah check-out hari ini',
    );
  });

  it('a live punch keeps no client time', async () => {
    const { att, svc } = make();
    await svc.checkIn(user, punchAt(), AT_0810);
    expect(att.created?.checkInClientAt).toBeNull();
  });
});

describe('AttendanceService offline punch', () => {
  it('keeps a live punch (no capturedAt) on the server clock', async () => {
    const { att, svc } = make();
    await svc.checkIn(user, punchAt(), AT_0810);
    expect(att.created).toMatchObject({ status: 'PRESENT', checkInAt: AT_0810, lateMinutes: 0 });
  });

  it('records device time and stays PRESENT when it synced inside the auto-accept window', async () => {
    const { att, svc } = make();
    // Captured 08:10, flushed 08:15 — five minutes late, well inside the 10-minute window.
    await svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 5 * 60_000));
    expect(att.created).toMatchObject({ status: 'PRESENT', checkInAt: AT_0810 });
  });

  // HR-18: a punch accepted on the device's clock (up to the auto-accept window early) carried no
  // trace that the clock was the device's. The face and geofence were checked live at server time, but
  // the recorded minute is the device's claim: leave the gap on the row's adjustment trail for HR.
  it('HR-18 · leaves the device-vs-server gap on the adjustment trail of an auto-accepted offline punch', async () => {
    const { att, svc } = make();
    await svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 5 * 60_000));
    expect(att.adjustments).toHaveLength(1);
    expect(att.adjustments[0]!.reason).toMatch(/waktu perangkat.*5 menit/i);
    expect(att.adjustments[0]!.approvedBy).toBeNull();
  });

  it('HR-18 · a live punch, or an offline one inside the clock-skew tolerance, adds no trail entry', async () => {
    const { att, svc } = make();
    await svc.checkIn(user, punchAt(), AT_0810);
    expect(att.adjustments).toHaveLength(0);
    const b = make();
    await b.svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 60_000));
    expect(b.att.adjustments).toHaveLength(0);
  });

  it('HR-18 · a failing trail write never loses the punch', async () => {
    const { att, svc } = make();
    jest.spyOn(att, 'recordAdjustment').mockRejectedValueOnce(new Error('db blip'));
    await svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 5 * 60_000));
    expect(att.created).toMatchObject({ status: 'PRESENT', checkInAt: AT_0810 });
  });

  it('marks a late-synced punch PENDING but keeps the device-time lateness', async () => {
    const { att, svc } = make();
    // Captured 08:30 (30 min late), flushed two hours later.
    await svc.checkIn(user, punchAt(AT_0830), new Date(AT_0830.getTime() + 2 * 3_600_000));
    expect(att.created).toMatchObject({
      status: 'PENDING',
      lateMinutes: 30,
      checkInAt: AT_0830,
    });
  });

  it('treats every offline punch as PENDING when auto-accept is switched off', async () => {
    const { att, svc } = make({ autoAcceptMinutes: 0 });
    await svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 1_000));
    expect(att.created).toMatchObject({ status: 'PENDING' });
  });

  it('clamps a device clock running ahead back to server time', async () => {
    const { att, svc } = make();
    const future = new Date(AT_0810.getTime() + 6 * 3_600_000);
    await svc.checkIn(user, punchAt(future), AT_0810);
    expect(att.created?.checkInAt).toEqual(AT_0810);
    expect(att.created?.status).toBe('PRESENT');
  });

  it('rejects a punch older than the offline age limit', async () => {
    const { svc } = make({ maxAgeHours: 24 });
    const threeDaysLater = new Date(AT_0810.getTime() + 72 * 3_600_000);
    await expect(svc.checkIn(user, punchAt(AT_0810), threeDaysLater)).rejects.toThrow(
      BadRequestException,
    );
  });

  /*
   * The replay of a punch that already landed.
   *
   * The face punch rides the offline capture queue, and the queue retries a job it never
   * got an answer for — including the answer lost AFTER the row was written. That retry
   * used to get "Sudah check-in hari ini", a 400, which `isRetryable` in offline-queue.ts
   * correctly does not retry: the job was marked failed and the employee was told their
   * attendance did not record while it had.
   */
  it('answers a replayed check-in with the punch already recorded', async () => {
    const att = new FakeAtt();
    att.row = { id: 'a1', checkInAt: AT_0810, status: 'PRESENT' } as Attendance;
    const { svc } = make({ att });

    const out = await svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 60_000));

    expect(out.id).toBe('a1');
    expect(att.created).toBeUndefined();
  });

  /*
   * Not a replay. A punch with no `capturedAt` is a live one, and a second live punch is a
   * genuine second attempt — the employee is standing at the reader pressing it again.
   */
  it('still refuses a live second check-in', async () => {
    const att = new FakeAtt();
    att.row = { id: 'a1', checkInAt: AT_0810, status: 'PRESENT' } as Attendance;
    const { svc } = make({ att });
    await expect(svc.checkIn(user, punchAt(), AT_0830)).rejects.toThrow('Sudah check-in hari ini');
  });

  // A queued punch from a DIFFERENT moment is also not a replay of this one.
  it('still refuses an offline punch captured at another moment', async () => {
    const att = new FakeAtt();
    att.row = { id: 'a1', checkInAt: AT_0810, status: 'PRESENT' } as Attendance;
    const { svc } = make({ att });
    await expect(
      svc.checkIn(user, punchAt(AT_0830), new Date(AT_0830.getTime() + 60_000)),
    ).rejects.toThrow('Sudah check-in hari ini');
  });

  it('answers a replayed check-out with the punch already recorded', async () => {
    const att = new FakeAtt();
    att.row = {
      id: 'a1',
      checkInAt: AT_0810,
      checkOutAt: AT_1610,
      status: 'PRESENT',
    } as Attendance;
    const { svc } = make({ att });

    const out = await svc.checkOut(user, punchAt(AT_1610), new Date(AT_1610.getTime() + 60_000));

    expect(out.id).toBe('a1');
    expect(att.patched).toBeUndefined();
  });

  it('still refuses a live second check-out', async () => {
    const att = new FakeAtt();
    att.row = {
      id: 'a1',
      checkInAt: AT_0810,
      checkOutAt: AT_1610,
      status: 'PRESENT',
    } as Attendance;
    const { svc } = make({ att });
    await expect(svc.checkOut(user, punchAt(), AT_1610)).rejects.toThrow(
      'Sudah check-out hari ini',
    );
  });

  it('floors an offline check-out at check-in so it cannot shorten below zero', async () => {
    const att = new FakeAtt();
    att.row = { id: 'a1', checkInAt: AT_1610, status: 'PRESENT' } as Attendance;
    const { svc } = make({ att });
    // Device claims 08:10, hours before the recorded check-in.
    await svc.checkOut(user, punchAt(AT_0810), new Date(AT_1610.getTime() + 60_000));
    expect(att.patched?.checkOutAt).toEqual(AT_1610);
    expect(att.patched?.workingMinutes).toBe(0);
  });

  it('never turns a check-out into PENDING', async () => {
    const att = new FakeAtt();
    att.row = { id: 'a1', checkInAt: AT_0810, status: 'PRESENT' } as Attendance;
    const { svc } = make({ att });
    await svc.checkOut(user, punchAt(AT_1610), new Date(AT_1610.getTime() + 5 * 3_600_000));
    expect(att.statusPatch).toBeUndefined();
    expect(att.patched?.checkOutAt).toEqual(AT_1610);
    expect(att.patched?.workingMinutes).toBe(480);
  });
});

describe('AttendanceService photo storage', () => {
  it('records the punch even when the photo bucket is broken', async () => {
    const { att, svc } = make({
      storage: {
        put: async () => {
          throw new Error('No value provided for input HTTP label: Bucket');
        },
      },
    });

    await svc.checkIn(user, punchAt(), AT_0810);

    // The day is still marked present; only the evidence photo is missing.
    expect(att.created).toMatchObject({ status: 'PRESENT', checkInPhotoUrl: null });
  });

  // B-18: the KEY is recorded, never the public URL. A permanent public link to a face
  // frame, sitting in a column anyone with read access can copy, is what that fixes.
  it('stores the storage key, not the public url, when the bucket is healthy', async () => {
    const { att, svc } = make({
      storage: {
        put: async () => ({ url: 'https://cdn/hr/attendance/a.jpg', key: 'hr/attendance/a.jpg' }),
      },
    });

    await svc.checkIn(user, punchAt(), AT_0810);

    expect(att.created?.checkInPhotoUrl).toBe('hr/attendance/a.jpg');
  });
});

describe('AttendanceService.decide', () => {
  function pending(lateMinutes = 0): FakeAtt {
    const att = new FakeAtt();
    att.row = {
      id: 'a1',
      depotId: 'd1',
      status: 'PENDING',
      lateMinutes,
      // The local day, stored as UTC midnight (see calendarDayText).
      workDate: new Date('2026-07-24T00:00:00.000Z'),
      checkInAt: AT_0830,
      checkOutAt: null,
    } as Attendance;
    return att;
  }

  it('approves an on-time punch to PRESENT and writes the audit row', async () => {
    const att = pending(0);
    const { svc } = make({ att });
    await svc.decide(hr, 'a1', 'APPROVE');
    expect(att.statusPatch).toBe('PRESENT');
    expect(att.adjustments[0]).toMatchObject({ approvedBy: 'hr-1' });
    expect(att.adjustments[0].reason).toContain('APPROVE');
  });

  it('approves a late punch to LATE, keeping the recorded lateness', async () => {
    const att = pending(30);
    const { svc } = make({ att });
    const row = await svc.decide(hr, 'a1', 'APPROVE', 'sinyal mati di depot');
    expect(row.status).toBe('LATE');
    expect(att.adjustments[0].reason).toBe('sinyal mati di depot');
  });

  it('rejects to ABSENT instead of deleting the row', async () => {
    const att = pending(0);
    const { svc } = make({ att });
    await svc.decide(hr, 'a1', 'REJECT');
    expect(att.statusPatch).toBe('ABSENT');
  });

  describe('what the employee is told', () => {
    const notices = () => {
      const sent: {
        event: string;
        phone: string;
        vars: Record<string, string>;
        subjectId: string | null;
        depotId?: string | null;
        dedupeKey?: string;
      }[] = [];
      return {
        sent,
        notify: async (
          event: string,
          phone: string,
          vars: Record<string, string>,
          subjectId: string | null,
          depotId?: string | null,
          dedupeKey?: string,
        ) => {
          sent.push({ event, phone, vars, subjectId, depotId, dedupeKey });
        },
      };
    };
    const login = { authSubjectId: 'acct-1', phone: '0811', fullName: 'Budi' };

    it('tells them a held punch stands as late, which a held punch could not say when it was taken', async () => {
      const { sent, notify } = notices();
      const { svc } = make({ att: pending(30), person: login, notify });
      await svc.decide(hr, 'a1', 'APPROVE');
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ event: 'ATTENDANCE_LATE', phone: '0811', subjectId: 'acct-1' });
      expect(sent[0].vars).toMatchObject({ name: 'Budi', minutes: '30' });
      // The key check-in used for the same day: crm files the first and drops the second.
      expect(sent[0].dedupeKey).toBe('attendance-late:e1:2026-07-24');
    });

    it('tells them a rejected punch makes the day an absence', async () => {
      const { sent, notify } = notices();
      const { svc } = make({ att: pending(0), person: login, notify });
      await svc.decide(hr, 'a1', 'REJECT');
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ event: 'ATTENDANCE_REJECTED', phone: '0811', subjectId: 'acct-1' });
      expect(sent[0].vars.name).toBe('Budi');
      expect(sent[0].vars.date).toMatch(/\d{4}/);
      expect(sent[0].dedupeKey).toBe('attendance-rejected:e1:2026-07-24');
    });

    it('files the notice after the trail row, so a decision never has a notice and no record', async () => {
      const order: string[] = [];
      const att = pending(30);
      const record = att.recordAdjustment.bind(att);
      att.recordAdjustment = async (data) => {
        order.push('trail');
        await record(data);
      };
      const { svc } = make({
        att,
        person: login,
        notify: async () => {
          order.push('notice');
        },
      });
      await svc.decide(hr, 'a1', 'APPROVE');
      expect(order).toEqual(['trail', 'notice']);
    });

    it('says nothing when the trail row cannot be written, and the caller sees the failure', async () => {
      const { sent, notify } = notices();
      const att = pending(30);
      jest.spyOn(att, 'recordAdjustment').mockRejectedValueOnce(new Error('db blip'));
      const { svc } = make({ att, person: login, notify });
      await expect(svc.decide(hr, 'a1', 'APPROVE')).rejects.toThrow('db blip');
      expect(sent).toEqual([]);
    });

    it('says nothing about an on-time punch that is approved, or to an employee with no login', async () => {
      const onTime = notices();
      await make({ att: pending(0), person: login, notify: onTime.notify }).svc.decide(hr, 'a1', 'APPROVE');
      expect(onTime.sent).toEqual([]);

      const noLogin = notices();
      await make({ att: pending(30), person: { ...login, authSubjectId: null }, notify: noLogin.notify }).svc.decide(
        hr,
        'a1',
        'APPROVE',
      );
      const noLoginReject = notices();
      await make({ att: pending(0), person: { ...login, authSubjectId: null }, notify: noLoginReject.notify }).svc.decide(
        hr,
        'a1',
        'REJECT',
      );
      expect(noLogin.sent).toEqual([]);
      expect(noLoginReject.sent).toEqual([]);
    });

    it('still saves the decision when the notice cannot be filed', async () => {
      const att = pending(0);
      const { svc } = make({
        att,
        person: login,
        notify: async () => {
          throw new Error('crm down');
        },
      });
      await expect(svc.decide(hr, 'a1', 'REJECT')).resolves.toBeDefined();
      expect(att.statusPatch).toBe('ABSENT');
    });
  });

  it('refuses to decide a row twice', async () => {
    const att = pending(0);
    att.row = { ...(att.row as Attendance), status: 'PRESENT' } as Attendance;
    const { svc } = make({ att });
    await expect(svc.decide(hr, 'a1', 'APPROVE')).rejects.toThrow(BadRequestException);
  });

  it('404s on an unknown row', async () => {
    const { svc } = make();
    await expect(svc.decide(hr, 'a1', 'APPROVE')).rejects.toThrow(NotFoundException);
  });

  it('refuses a depot-locked decider from another depot', async () => {
    const att = pending(0);
    const { svc } = make({ att });
    const otherDepot: AuthenticatedUser = {
      sub: 'mgr',
      role: 'MANAGER' as never,
      phone: '08',
      depotId: 'd2',
    };
    await expect(svc.decide(otherDepot, 'a1', 'APPROVE')).rejects.toThrow(ForbiddenException);
  });

  // HR-1: a punch left PENDING is a day somebody else decides, whatever the caller's role. `hr-1`
  // is the login behind this employee here.
  it('refuses to decide the caller’s own day, a SUPER_ADMIN included, and changes nothing', async () => {
    const att = pending(0);
    const { svc } = make({ att, person: { authSubjectId: 'hr-1' } });
    await expect(svc.decide(hr, 'a1', 'APPROVE')).rejects.toThrow(
      'Anda tidak boleh memutuskan absen Anda sendiri',
    );
    const root: AuthenticatedUser = { ...hr, role: 'SUPER_ADMIN' as never };
    await expect(svc.decide(root, 'a1', 'REJECT')).rejects.toThrow(ForbiddenException);
    expect(att.statusPatch).toBeUndefined();
    expect(att.adjustments).toHaveLength(0);
  });

  it('still lets the same caller decide somebody else’s day', async () => {
    const att = pending(0);
    const { svc } = make({ att, person: { authSubjectId: 'somebody-else' } });
    await svc.decide(hr, 'a1', 'APPROVE');
    expect(att.statusPatch).toBe('PRESENT');
  });

  it('404s when the employee behind the row is gone', async () => {
    const att = pending(0);
    const { svc } = make({ att, person: null });
    await expect(svc.decide(hr, 'a1', 'APPROVE')).rejects.toThrow(NotFoundException);
    expect(att.statusPatch).toBeUndefined();
  });
});

/*
 * Sentry 2026-11-18 01:14 UTC: `Unique constraint failed on (employeeId, workDate)` from
 * POST /attendance/check-in, a 500.
 *
 * The replay guard above handles a twin that arrives AFTER the first punch's row exists. The
 * one that arrives while the first is still in flight — face check against NEO (~2 s), photo
 * upload — reads "no row yet" too, and both write. The unique index keeps the data right; the
 * loser used to surface the bare Prisma error. It is now answered exactly as if it had arrived
 * a moment later.
 */
describe('AttendanceService check-in that loses the race to its twin', () => {
  /** The other request's row lands between this request's read and its write. */
  class RacingAtt extends FakeAtt {
    constructor(
      private readonly winner: Partial<Attendance> | null,
      private readonly failure: unknown = new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { target: ['employeeId', 'workDate'] },
      }),
    ) {
      super();
    }
    async create(): Promise<Attendance> {
      if (this.winner) this.row = { id: 'a-twin', ...this.winner } as Attendance;
      throw this.failure;
    }
  }

  it('answers the twin of a queued punch with the row that punch wrote', async () => {
    const att = new RacingAtt({ checkInAt: AT_0810 });
    const { svc } = make({ att });
    await expect(
      svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 60_000)),
    ).resolves.toMatchObject({ id: 'a-twin', checkInAt: AT_0810 });
  });

  it('refuses a different punch that lost the race, as "already checked in"', async () => {
    const att = new RacingAtt({ checkInAt: AT_0810 });
    const { svc } = make({ att });
    await expect(svc.checkIn(user, punchAt(), AT_0830)).rejects.toThrow(BadRequestException);
  });

  it('still surfaces a write failure that is not the day already taken', async () => {
    const att = new RacingAtt(null, new Error('database unreachable'));
    const { svc } = make({ att });
    await expect(svc.checkIn(user, punchAt(), AT_0830)).rejects.toThrow('database unreachable');
  });

  it('still surfaces a unique violation with no row behind it', async () => {
    const att = new RacingAtt(null);
    const { svc } = make({ att });
    await expect(svc.checkIn(user, punchAt(), AT_0830)).rejects.toThrow(
      Prisma.PrismaClientKnownRequestError,
    );
  });
});

/*
 * Review of the race fix. A day can hold a row with NO check-in: approved leave writes
 * {status: LEAVE, checkInAt: null}, and HR's manual entries can too. The pre-check let a
 * punch through to `create`, which then hit the same unique index on every attempt — the
 * same 500 the Sentry issue shows, and nothing the employee could do about it.
 */
describe('AttendanceService check-in on a day that already has a row without one', () => {
  it('tells an employee on leave to have HR cancel the day, without writing', async () => {
    const att = new FakeAtt();
    att.row = { id: 'leave-1', status: 'LEAVE', checkInAt: null } as unknown as Attendance;
    const { svc } = make({ att });
    await expect(svc.checkIn(user, punchAt(), AT_0830)).rejects.toThrow(/cuti/);
    expect(att.created).toBeUndefined();
  });

  it('refuses any other row with no check-in the same way, naming HR', async () => {
    const att = new FakeAtt();
    att.row = { id: 'abs-1', status: 'ABSENT', checkInAt: null } as unknown as Attendance;
    const { svc } = make({ att });
    await expect(svc.checkIn(user, punchAt(), AT_0830)).rejects.toThrow(/HR/);
    expect(att.created).toBeUndefined();
  });
});

describe('AttendanceService check-in write that fails after the frame was stored', () => {
  const dup = () =>
    new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'x',
      meta: { target: ['employeeId', 'workDate'] },
    });

  /** Stores frames and remembers what it was asked to delete. */
  function storage() {
    const removed: string[] = [];
    return {
      removed,
      put: async () => ({ url: 'https://s/hr/attendance/f1.jpg', key: 'hr/attendance/f1.jpg' }),
      remove: async (key: string) => {
        removed.push(key);
      },
    };
  }

  class Failing extends FakeAtt {
    /** Set by the failed write: the read after it is the RE-read (a replay check may read before). */
    createTried = false;
    constructor(
      private readonly winner: Partial<Attendance> | null,
      private readonly rereadFails = false,
    ) {
      super();
    }
    async findByEmployeeAndDate(): Promise<Attendance | null> {
      if (this.createTried && this.rereadFails) throw new Error('pool exhausted');
      return this.row;
    }
    async create(): Promise<Attendance> {
      this.createTried = true;
      if (this.winner) this.row = { id: 'a-twin', ...this.winner } as Attendance;
      throw dup();
    }
  }

  it('deletes the frame this request stored when its row was never written', async () => {
    const s = storage();
    const { svc } = make({ att: new Failing({ checkInAt: AT_0810 }), storage: s as never });
    await svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 60_000));
    expect(s.removed).toEqual(['hr/attendance/f1.jpg']);
  });

  it('leaves a client-uploaded photo alone: the twin row may point at the same one', async () => {
    const s = storage();
    const { svc } = make({ att: new Failing({ checkInAt: AT_0810 }), storage: s as never });
    const punch = { ...punchAt(AT_0810), photoUrl: 'hr/attendance/shared.jpg' };
    await svc.checkIn(user, punch, new Date(AT_0810.getTime() + 60_000));
    expect(s.removed).toEqual([]);
  });

  it('still answers the twin when deleting the stray frame fails', async () => {
    const s = {
      put: async () => ({ url: 'u', key: 'hr/attendance/f2.jpg' }),
      remove: async () => {
        throw new Error('AccessDenied');
      },
    };
    const { svc } = make({ att: new Failing({ checkInAt: AT_0810 }), storage: s as never });
    await expect(
      svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 60_000)),
    ).resolves.toMatchObject({ id: 'a-twin' });
  });

  it('keeps the unique violation as the error when the re-read itself fails', async () => {
    const { svc } = make({ att: new Failing({ checkInAt: AT_0810 }, true) });
    await expect(
      svc.checkIn(user, punchAt(AT_0810), new Date(AT_0810.getTime() + 60_000)),
    ).rejects.toThrow(Prisma.PrismaClientKnownRequestError);
  });
});

/*
 * HR-2: a check-out more than HR_MAX_SHIFT_HOURS after its check-in is held PENDING for HR, with the
 * minutes kept on the row. A forgotten check-out closed the next morning read 19-24 hours and was paid
 * as worked time and as overtime; real shifts on production run 13-14 hours, so 18 separates them.
 * Payroll counts only PRESENT/LATE rows (summaryMany, listWorkedMinutes), so PENDING is "not worked".
 */
describe('AttendanceService check-out past the shift cap (HR-2)', () => {
  const span = (h: number, m = 0) => (h * 60 + m) * 60_000;
  const openRow = (over: Partial<Attendance> = {}): FakeAtt => {
    const att = new FakeAtt();
    att.row = {
      id: 'a1',
      depotId: 'd1',
      checkInAt: AT_0810,
      status: 'PRESENT',
      lateMinutes: 0,
      ...over,
    } as Attendance;
    return att;
  };
  /** The check-out lands on a later local day than the check-in, so that day holds no row of its own. */
  class OpenSinceYesterday extends FakeAtt {
    async findByEmployeeAndDate(): Promise<Attendance | null> {
      return null;
    }
  }
  const sinceYesterday = (): FakeAtt => {
    const att = new OpenSinceYesterday();
    att.row = {
      id: 'a1',
      depotId: 'd1',
      checkInAt: AT_0810,
      status: 'PRESENT',
      lateMinutes: 0,
    } as Attendance;
    return att;
  };

  it('17h59 is a normal shift: counted, not held', async () => {
    const att = openRow();
    const { svc } = make({ att });
    const out = await svc.checkOut(user, punchAt(), new Date(AT_0810.getTime() + span(17, 59)));
    expect(att.patched?.workingMinutes).toBe(1079);
    expect(att.statusPatch).toBeUndefined();
    expect(out.status).toBe('PRESENT');
  });

  it('exactly the cap is still a shift: it is "more than" that is held', async () => {
    const att = openRow();
    const { svc } = make({ att });
    await svc.checkOut(user, punchAt(), new Date(AT_0810.getTime() + span(18)));
    expect(att.patched?.workingMinutes).toBe(1080);
    expect(att.statusPatch).toBeUndefined();
  });

  it('18h01 is held PENDING with the minutes kept, and the trail says why', async () => {
    const att = openRow();
    const { svc } = make({ att });
    const out = await svc.checkOut(user, punchAt(), new Date(AT_0810.getTime() + span(18, 1)));
    // Kept for HR to decide (or to adjust) from: the hold never throws the length away.
    expect(att.patched?.workingMinutes).toBe(1081);
    expect(att.statusPatch).toBe('PENDING');
    expect(out.status).toBe('PENDING');
    expect(att.adjustments).toHaveLength(1);
    expect(att.adjustments[0]!.reason).toMatch(/18 jam 1 menit melebihi batas 18 jam/);
    // The system held it, nobody decided: `ruledFromQueue` must not read this as HR's ruling.
    expect(att.adjustments[0]!.approvedBy).toBeNull();
    expect((att.adjustments[0]!.after as { status: string }).status).toBe('PENDING');
  });

  it('holds the forgotten check-out closed the next morning (the open row of the night before)', async () => {
    const att = sinceYesterday();
    const { svc } = make({ att });
    // 08:10 WIB on the 24th -> 07:30 WIB on the 25th.
    const out = await svc.checkOut(user, punchAt(), new Date(AT_0810.getTime() + span(23, 20)));
    expect(att.patched?.workingMinutes).toBe(1400);
    expect(out.status).toBe('PENDING');
  });

  it('holds an offline (queued) check-out the same way, measured on the device clock', async () => {
    const att = sinceYesterday();
    const { svc } = make({ att });
    const captured = new Date(AT_0810.getTime() + span(19));
    const out = await svc.checkOut(user, punchAt(captured), new Date(captured.getTime() + 5 * 60_000));
    expect(att.patched).toMatchObject({ checkOutAt: captured, checkOutClientAt: captured, workingMinutes: 1140 });
    expect(out.status).toBe('PENDING');
  });

  it.each(['PRESENT', 'LATE'] as const)('holds a %s day', async (status) => {
    const att = openRow({ status, lateMinutes: status === 'LATE' ? 20 : 0 });
    const { svc } = make({ att });
    await svc.checkOut(user, punchAt(), new Date(AT_0810.getTime() + span(20)));
    expect(att.statusPatch).toBe('PENDING');
  });

  it.each(['PENDING', 'ABSENT'] as const)(
    'leaves a %s day as it is: already waiting for HR, or already rejected',
    async (status) => {
      const att = openRow({ status });
      const { svc } = make({ att });
      await svc.checkOut(user, punchAt(), new Date(AT_0810.getTime() + span(20)));
      expect(att.patched?.workingMinutes).toBe(1200);
      expect(att.statusPatch).toBeUndefined();
      expect(att.adjustments).toHaveLength(0);
    },
  );

  it('holds the day even when HR already ruled on it from the queue: that ruling predates the length', async () => {
    class Ruled extends FakeAtt {
      async listAdjustments(): Promise<never[]> {
        return [{ approvedBy: 'hr-9', before: { status: 'PENDING' } }] as never[];
      }
    }
    const att = new Ruled();
    att.row = { id: 'a1', depotId: 'd1', checkInAt: AT_0810, status: 'PRESENT', lateMinutes: 0 } as Attendance;
    const { svc } = make({ att });
    await svc.checkOut(user, punchAt(), new Date(AT_0810.getTime() + span(19)));
    expect(att.statusPatch).toBe('PENDING');
  });

  it('follows the configured cap rather than a fixed 18 hours', async () => {
    const tight = make({ att: openRow(), maxShiftHours: 12 });
    await tight.svc.checkOut(user, punchAt(), new Date(AT_0810.getTime() + span(12, 1)));
    expect(tight.att.statusPatch).toBe('PENDING');

    const wide = make({ att: openRow(), maxShiftHours: 24 });
    await wide.svc.checkOut(user, punchAt(), new Date(AT_0810.getTime() + span(20)));
    expect(wide.att.statusPatch).toBeUndefined();
  });

  it('keeps the hold when the trail note cannot be written', async () => {
    const att = openRow();
    jest.spyOn(att, 'recordAdjustment').mockRejectedValueOnce(new Error('db blip'));
    const { svc } = make({ att });
    const out = await svc.checkOut(user, punchAt(), new Date(AT_0810.getTime() + span(19)));
    expect(out.status).toBe('PENDING');
    expect(att.statusPatch).toBe('PENDING');
  });

  // The closing punch is not the only way a day ends up past the cap; `decide` is how HR resolves one.
  describe('HR decides the held day', () => {
    const held = (): FakeAtt =>
      openRow({
        status: 'PENDING',
        checkOutAt: new Date(AT_0810.getTime() + span(19)),
        workingMinutes: 1140,
      });

    it('approving counts it, and the trail names the length as the reason', async () => {
      const att = held();
      const { svc } = make({ att });
      await svc.decide(hr, 'a1', 'APPROVE');
      expect(att.statusPatch).toBe('PRESENT');
      expect(att.adjustments[0]).toMatchObject({ approvedBy: 'hr-1', reason: 'Shift melebihi batas jam: APPROVE' });
    });

    it('rejecting makes it ABSENT, and HR’s own note replaces the generic reason', async () => {
      const att = held();
      const { svc } = make({ att });
      await svc.decide(hr, 'a1', 'REJECT', 'lupa absen pulang');
      expect(att.statusPatch).toBe('ABSENT');
      expect(att.adjustments[0]).toMatchObject({ reason: 'lupa absen pulang' });
    });

    it('is never the employee’s own call, a SUPER_ADMIN included', async () => {
      const att = held();
      const { svc } = make({ att, person: { authSubjectId: 'hr-1' } });
      await expect(svc.decide(hr, 'a1', 'APPROVE')).rejects.toThrow(
        'Anda tidak boleh memutuskan absen Anda sendiri',
      );
      await expect(
        svc.decide({ ...hr, role: 'SUPER_ADMIN' as never }, 'a1', 'APPROVE'),
      ).rejects.toThrow(ForbiddenException);
      expect(att.statusPatch).toBeUndefined();
    });

    it('a day waiting for another reason keeps the old wording', async () => {
      const att = openRow({ status: 'PENDING', checkOutAt: null, workingMinutes: null });
      const { svc } = make({ att });
      await svc.decide(hr, 'a1', 'APPROVE');
      expect(att.adjustments[0]!.reason).toBe('Absen offline: APPROVE');
    });
  });
});
