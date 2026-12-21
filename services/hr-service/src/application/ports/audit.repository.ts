import { AuditLog } from '../../../prisma/generated/client';

export const AUDIT_REPOSITORY = Symbol('AUDIT_REPOSITORY');

export interface AuditWrite {
  actorId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  /** Free-form JSON snapshots (serialized by the adapter). null = not captured. */
  before: unknown;
  after: unknown;
  ip: string | null;
  /** Pay and its kin: kept ten years. Decided from the action when not given. */
  longKeep?: boolean;
}

export interface AuditListFilter {
  entity?: string;
  entityId?: string;
  actorId?: string;
  skip: number;
  take: number;
}

export interface AuditRepository {
  write(entry: AuditWrite): Promise<void>;
  list(filter: AuditListFilter): Promise<{ rows: AuditLog[]; total: number }>;
  /**
   * HR-2: delete trail rows older than the cutoff. Returns rows deleted. A pay row (`longKeep`) goes only past
   * `longKeepCutoff` (ten years), and with none given it is never deleted: the database refuses an earlier one,
   * and one refused row fails the whole statement.
   */
  deleteBefore(cutoff: Date, longKeepCutoff?: Date): Promise<number>;
}
