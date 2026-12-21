import { ServiceUnavailableException } from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import { Attendance, Employee } from '../../prisma/generated/client';
import { HrConfigService } from '../../src/config/hr-config.service';
import { AttendanceService, FacePunch } from '../../src/application/services/attendance.service';
import { AttendanceRepository } from '../../src/application/ports/attendance.repository';
import { FaceVerifier } from '../../src/application/ports/face-verifier.port';
import { FaceEmbeddingRepository } from '../../src/application/ports/face-embedding.repository';
import { EmployeeRepository } from '../../src/application/ports/employee.repository';
import { StoragePort } from '../../src/application/ports/storage.port';
import { PhotoStampMeta, PhotoStampPort } from '../../src/application/ports/photo-stamp.port';
import { FaceService } from '../../src/application/services/face.service';

/** Owner, 2026-12-14: attendance is a stamped photo; no face is recognised and none is enrolled. */

const user: AuthenticatedUser = { sub: 'auth-1', role: 'STAFF_DEPOT' as never, phone: '08', depotId: 'd1' };
const punch: FacePunch = {
  image: Buffer.from('frame'),
  photoUrl: 'hr/attendance/uploaded-by-client.jpg',
  lat: -6.2622,
  lng: 106.9481,
  altitudeM: 37.7,
  headingDeg: 229,
};
const AT = new Date('2026-12-14T00:55:00Z'); // 07:55 WIB

function make({ today = null as Attendance | null, stamper = true, config: extra = {} } = {}) {
  const created: Partial<Attendance>[] = [];
  const checkOuts: Record<string, unknown>[] = [];
  const statuses: string[] = [];
  const reasons: string[] = [];
  const stored: Buffer[] = [];
  const stamps: PhotoStampMeta[] = [];
  const state = { storageKey: 'hr/attendance/stamped.jpg' as string | null, stampFails: false };
  const repo = {
    findByEmployeeAndDate: async () => today,
    findById: async () => today,
    create: async (data: Partial<Attendance>) => {
      created.push(data);
      return { id: 'a-new', ...data } as Attendance;
    },
    patchCheckOut: async (id: string, data: Record<string, unknown>) => {
      checkOuts.push(data);
      return { ...(today as Attendance), ...data, id } as Attendance;
    },
    patchStatus: async (_id: string, status: string) => {
      statuses.push(status);
      return { ...(today as Attendance), status } as Attendance;
    },
    listAdjustments: async () => [],
    recordAdjustment: async (entry: { reason: string }) => {
      reasons.push(entry.reason);
    },
    countPunches: async () => 197,
  } as unknown as AttendanceRepository;
  const verify = jest.fn();
  const verifier = { enroll: jest.fn(), verify } as unknown as FaceVerifier;
  const faces = { listActiveByEmployee: jest.fn(async () => []) } as unknown as FaceEmbeddingRepository;
  const employees = {
    findByAuthSubjectId: async () =>
      ({ id: 'e1', depotId: 'd1', status: 'ACTIVE', fullName: 'Budi', faceConsentAt: null }) as Employee,
    findById: async () => ({ id: 'e1', depotId: 'd1', status: 'ACTIVE', fullName: 'Budi' }) as Employee,
  } as unknown as EmployeeRepository;
  const config = {
    timeZone: 'Asia/Jakarta',
    photoOnlyAttendance: true,
    depotAssignmentEnabled: false,
    workStartTime: () => '08:00',
    lateToleranceMinutes: () => 15,
    offlineAutoAcceptMinutes: () => 10,
    offlineMaxAgeHours: () => 72,
    geofence: () => ({ lat: null, lng: null, radiusM: 0 }),
    ...extra,
  } as unknown as HrConfigService;
  const storage = {
    put: async ({ body }: { body: Buffer }) => {
      stored.push(body);
      return { key: state.storageKey };
    },
    remove: async () => undefined,
  } as unknown as StoragePort;
  const stampPort: PhotoStampPort = {
    stamp: async (frame, meta) => {
      if (state.stampFails) throw new Error('no font');
      stamps.push(meta);
      return Buffer.from(`${frame.toString()}+stamp`);
    },
  };
  const svc = new AttendanceService(
    repo, verifier, faces, employees, config, storage,
    undefined, undefined, undefined, undefined, undefined, stamper ? stampPort : undefined,
  );
  return { svc, created, checkOuts, statuses, reasons, stored, stamps, state, verify, faces };
}

describe('photo-only attendance', () => {
  it('counts an on-time punch from someone with no face on file, without asking any face engine', async () => {
    const t = make();
    await t.svc.checkIn(user, punch, AT);

    expect(t.created[0]).toMatchObject({ status: 'PRESENT', checkInScore: null });
    expect(t.verify).not.toHaveBeenCalled();
    expect(t.faces.listActiveByEmployee).not.toHaveBeenCalled();
  });

  it('keeps the frame the server stamped, never the key the client sent', async () => {
    const t = make();
    await t.svc.checkIn(user, punch, AT);

    expect(t.stored.map(String)).toEqual(['frame+stamp']);
    expect(t.created[0].checkInPhotoUrl).toBe('hr/attendance/stamped.jpg');
    expect(t.stamps[0]).toEqual({
      takenAt: AT, lat: punch.lat, lng: punch.lng, altitudeM: 37.7, headingDeg: 229, index: 198,
      accuracyM: null, kind: 'in',
    });
  });

  it('still marks a late punch late', async () => {
    const t = make();
    await t.svc.checkIn(user, punch, new Date('2026-12-14T01:30:00Z')); // 08:30 WIB
    expect(t.created[0].status).toBe('LATE');
  });

  it('stamps an offline punch with the moment it was taken, and still sends a stale one to HR', async () => {
    const t = make();
    const capturedAt = new Date('2026-12-14T00:00:00Z');
    await t.svc.checkIn(user, { ...punch, capturedAt }, AT);

    expect(t.stamps[0].takenAt).toEqual(capturedAt);
    expect(t.created[0].status).toBe('PENDING');
  });

  // 2026-12-21: 23 punches queued through an outage were approved, and every trail read "Wajah belum diverifikasi".
  it("records HR's decision on a late punch as an offline one: no face was ever to be verified", async () => {
    const t = make({
      today: {
        id: 'a1', employeeId: 'e1', depotId: 'd1', status: 'PENDING', lateMinutes: 0, workingMinutes: null,
        checkInScore: null, checkInPhotoUrl: 'hr/attendance/stamped.jpg', checkOutScore: null, checkOutPhotoUrl: null,
      } as unknown as Attendance,
    });
    await t.svc.decide(user, 'a1', 'APPROVE');

    expect(t.statuses).toEqual(['PRESENT']);
    expect(t.reasons).toEqual(['Absen offline: APPROVE']);
  });

  it('stores the bare frame rather than lose the punch when it cannot be stamped', async () => {
    const t = make();
    t.state.stampFails = true;
    await t.svc.checkIn(user, punch, AT);

    expect(t.stored.map(String)).toEqual(['frame']);
    expect(t.created[0].status).toBe('PRESENT');
  });

  it('leaves height and heading out for a phone that did not send them', async () => {
    const t = make();
    await t.svc.checkIn(user, { ...punch, altitudeM: undefined, headingDeg: undefined }, AT);

    expect(t.stamps[0]).toMatchObject({ altitudeM: null, headingDeg: null });
  });

  it('stores the frame as sent when nothing is there to stamp it', async () => {
    const t = make({ stamper: false });
    await t.svc.checkIn(user, punch, AT);

    expect(t.stored.map(String)).toEqual(['frame']);
  });

  it('tells the app there is nothing to enrol, so it opens the camera', async () => {
    const counted = jest.fn(async () => 0);
    const faces = new FaceService(
      {} as FaceVerifier,
      { countActiveByEmployee: counted } as unknown as FaceEmbeddingRepository,
      { getSelf: async () => ({ id: 'e1', status: 'ACTIVE' }) } as never,
      { photoOnlyAttendance: true } as HrConfigService,
    );

    await expect(faces.selfEnrolled(user)).resolves.toEqual({ enrolled: true });
    expect(counted).not.toHaveBeenCalled();
  });

  it('refuses a punch whose photo cannot be kept: the photo is the only proof', async () => {
    const t = make();
    t.state.storageKey = null;
    await expect(t.svc.checkIn(user, punch, AT)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(t.created).toHaveLength(0);
  });

  it('closes a counted day without sending it to HR', async () => {
    const today = {
      id: 'a1', employeeId: 'e1', depotId: 'd1', status: 'PRESENT',
      checkInAt: new Date('2026-12-14T00:55:00Z'), checkOutAt: null,
    } as unknown as Attendance;
    const t = make({ today });
    const result = await t.svc.checkOut(user, punch, new Date('2026-12-14T10:00:00Z'));

    expect(t.checkOuts[0]).toMatchObject({ checkOutScore: null, checkOutPhotoUrl: 'hr/attendance/stamped.jpg' });
    expect(t.stamps[0].kind).toBe('out');
    expect(t.statuses).toEqual([]);
    expect(result.status).toBe('PRESENT');
  });
});

describe('fake GPS', () => {
  const required = { requireLocationCheck: true };

  it('refuses a punch from an app that could not check the location, once that is required', async () => {
    const t = make({ config: required });
    await expect(t.svc.checkIn(user, punch, AT)).rejects.toThrow('Perbarui aplikasi Ops');
    await expect(t.svc.checkIn(user, { ...punch, locationChecked: false }, AT)).rejects.toThrow('Perbarui');
    expect([t.created, t.stored]).toEqual([[], []]);
  });

  it('takes a punch the app confirmed', async () => {
    const t = make({ config: required });
    await t.svc.checkIn(user, { ...punch, locationChecked: true }, AT);
    expect(t.created).toHaveLength(1);
  });

  it('refuses an unchecked check-out too', async () => {
    const today = { id: 'a1', employeeId: 'e1', depotId: 'd1', status: 'PRESENT', checkInAt: new Date('2026-12-14T00:55:00Z') } as unknown as Attendance;
    const t = make({ today, config: required });
    await expect(t.svc.checkOut(user, punch, new Date('2026-12-14T10:00:00Z'))).rejects.toThrow('Perbarui');
    expect(t.checkOuts).toEqual([]);
  });
});
