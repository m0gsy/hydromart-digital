import { BadRequestException } from '@nestjs/common';
import { AuthenticatedUser } from '@hydromart/platform';

import { HrConfigService } from '../../src/config/hr-config.service';
import { FacePurgeService } from '../../src/application/services/face-purge.service';
import { FaceService } from '../../src/application/services/face.service';
import { FaceMaintenanceRepository } from '../../src/application/ports/face-maintenance.repository';
import { FaceVerifier } from '../../src/application/ports/face-verifier.port';

/** Owner, 2026-12-14: attendance is a photo now, so the faces held are deleted, and none are added. */

function make({ galleryDown = false, gallery = true } = {}) {
  const removed: string[] = [];
  const withdrawn: string[] = [];
  const purged: Date[] = [];
  const verifier = {
    ...(gallery
      ? {
          listEnrolled: async () => {
            if (galleryDown) throw new Error('NEO unreachable');
            return ['e1', 'orphan'];
          },
          remove: async ({ userId }: { userId: string }) => {
            removed.push(userId);
          },
        }
      : {}),
  } as unknown as FaceVerifier;
  const upkeep = {
    faceDataHolders: async () => [{ id: 'e1', fullName: 'Budi' }],
    purgeShadowSamples: async (before: Date) => {
      purged.push(before);
      return 12;
    },
  } as unknown as FaceMaintenanceRepository;
  const faces = {
    withdrawConsent: async ({ id }: { id: string }) => {
      withdrawn.push(id);
      return { deleted: 3 };
    },
  } as unknown as FaceService;
  return { svc: new FacePurgeService(verifier, upkeep, faces), removed, withdrawn, purged };
}

describe('deleting every face held', () => {
  it('only counts unless told to apply', async () => {
    const t = make();
    await expect(t.svc.run({ apply: false })).resolves.toEqual({
      applied: false, gallery: 2, holders: 1, templates: 0, samples: 0,
    });
    expect([t.removed, t.withdrawn, t.purged]).toEqual([[], [], []]);
  });

  it('empties the gallery, orphans included, then every employee and the samples', async () => {
    const t = make();
    await expect(t.svc.run({ apply: true })).resolves.toEqual({
      applied: true, gallery: 2, holders: 1, templates: 3, samples: 12,
    });
    expect(t.removed).toEqual(['e1', 'orphan']);
    expect(t.withdrawn).toEqual(['e1']);
  });

  it('deletes nothing when the gallery cannot be read, unless the gallery is skipped', async () => {
    const t = make({ galleryDown: true });
    await expect(t.svc.run({ apply: true })).rejects.toThrow('NEO unreachable');
    expect(t.withdrawn).toEqual([]);

    await expect(t.svc.run({ apply: true, skipGallery: true })).resolves.toMatchObject({ gallery: null });
    expect(t.withdrawn).toEqual(['e1']);
  });

  it('works with an engine that keeps no gallery', async () => {
    const t = make({ gallery: false });
    await expect(t.svc.run({ apply: true })).resolves.toMatchObject({ gallery: null, templates: 3 });
  });
});

describe('photo-only attendance collects no new faces', () => {
  const user = { sub: 'auth-1' } as AuthenticatedUser;
  const getById = jest.fn();
  const getSelf = jest.fn();
  const svc = new FaceService(
    {} as FaceVerifier,
    {} as never,
    { getById, getSelf } as never,
    { photoOnlyAttendance: true } as HrConfigService,
  );

  it('refuses enrolment from the HR desk and from the old app, recording no consent', async () => {
    await expect(svc.enroll(user, 'e1', [Buffer.from('x')], null, true)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.enrollSelf(user, [Buffer.from('x')], true)).rejects.toBeInstanceOf(BadRequestException);
    expect(getById).not.toHaveBeenCalled();
    expect(getSelf).not.toHaveBeenCalled();
  });
});
