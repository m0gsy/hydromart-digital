import { Inject, Injectable } from '@nestjs/common';

import {
  FACE_MAINTENANCE_REPOSITORY,
  FaceMaintenanceRepository,
} from '../ports/face-maintenance.repository';
import { FACE_VERIFIER, FaceVerifier } from '../ports/face-verifier.port';
import { FaceService } from './face.service';

export interface FacePurgeReport {
  applied: boolean;
  /** Faces in the engine's own gallery (NEO). Null when it was not asked. */
  gallery: number | null;
  /** Employees with templates or a consent stamp on file. */
  holders: number;
  templates: number;
  samples: number;
}

/**
 * Owner, 2026-12-14: attendance is a stamped photo, so every face we hold is deleted: the gallery
 * at the engine, the templates and enrolment photos, the consent stamps and the comparison samples.
 * Irreversible, so it only counts unless told to apply.
 */
@Injectable()
export class FacePurgeService {
  constructor(
    @Inject(FACE_VERIFIER) private readonly verifier: FaceVerifier,
    @Inject(FACE_MAINTENANCE_REPOSITORY) private readonly upkeep: FaceMaintenanceRepository,
    private readonly faces: FaceService,
  ) {}

  async run({ apply, skipGallery = false }: { apply: boolean; skipGallery?: boolean }): Promise<FacePurgeReport> {
    // Read first: an engine that cannot be reached stops the run before anything is deleted, rather
    // than leaving faces at the provider with no record here of whose they were.
    const gallery =
      skipGallery || !this.verifier.listEnrolled ? null : await this.verifier.listEnrolled();
    const holders = await this.upkeep.faceDataHolders();
    const report = { applied: apply, gallery: gallery && gallery.length, holders: holders.length };
    if (!apply) return { ...report, templates: 0, samples: 0 };

    for (const userId of gallery ?? []) await this.verifier.remove?.({ userId, userName: '' });
    let templates = 0;
    for (const holder of holders) templates += (await this.faces.withdrawConsent(holder)).deleted;
    return { ...report, templates, samples: await this.upkeep.purgeShadowSamples(new Date()) };
  }
}
