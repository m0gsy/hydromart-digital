import { AuditLog } from '../../prisma/generated/client';
import { AuditService } from '../../src/application/services/audit.service';
import {
  AuditListFilter,
  AuditRepository,
  AuditWrite,
} from '../../src/application/ports/audit.repository';

function build(writeImpl?: (e: AuditWrite) => Promise<void>) {
  let lastFilter: AuditListFilter | undefined;
  const purged: Array<[Date, Date | undefined]> = [];
  const repo: AuditRepository = {
    write: writeImpl ?? (async () => undefined),
    list: async (filter) => {
      lastFilter = filter;
      return { rows: [{ id: 'a1' } as AuditLog], total: 1 };
    },
    deleteBefore: async (cutoff, longKeepCutoff) => {
      purged.push([cutoff, longKeepCutoff]);
      return 3;
    },
  };
  return { svc: new AuditService(repo), filter: () => lastFilter, purged };
}

const entry: AuditWrite = {
  actorId: 'u1',
  action: 'POST',
  entity: 'employees',
  entityId: 'e1',
  before: null,
  after: null,
  ip: '1.2.3.4',
};

describe('AuditService', () => {
  it('records an entry via the repository', async () => {
    const written: AuditWrite[] = [];
    const { svc } = build(async (e) => {
      written.push(e);
    });
    await svc.record(entry);
    // Labelled with its keep: an ordinary row is kept the usual two years.
    expect(written).toEqual([{ ...entry, longKeep: false }]);
  });

  it('swallows a write failure so audit never breaks the request', async () => {
    const { svc } = build(async () => {
      throw new Error('db down');
    });
    await expect(svc.record(entry)).resolves.toBeUndefined();
  });

  /*
   * HR-2: this trail lives in hr-service's own database, so the retention sweep that has
   * covered auth-service's `audit_logs` for a year had never heard of it. It kept the personal
   * data of departed staff with no window at all.
   */
  it('purges rows older than the cutoff and reports the count', async () => {
    const { svc } = build();
    await expect(svc.purgeOlderThan(new Date('2026-01-01'))).resolves.toEqual({ purged: 3 });
  });

  it('lets pay rows outlive the policy: ten years, whatever the cutoff says', async () => {
    const { svc, purged } = build();
    const cutoff = new Date(Date.now() - 730 * 86_400_000);
    await svc.purgeOlderThan(cutoff);
    const [asked, longKeep] = purged[0]!;
    expect(asked).toEqual(cutoff);
    expect(Date.now() - longKeep!.getTime()).toBeGreaterThanOrEqual(3650 * 86_400_000 - 1000);
  });

  it('keeps pay ten years when it records it, and nothing else', async () => {
    const written: AuditWrite[] = [];
    const { svc } = build(async (e) => void written.push(e));
    await svc.record({ ...entry, action: 'POST payroll/:id/approve' });
    await svc.record({ ...entry, action: 'POST leave' });
    await svc.recordFirst({ ...entry, action: 'PATCH employees/:id' });
    expect(written.map((w) => [w.action, w.longKeep])).toEqual([
      ['POST payroll/:id/approve', true],
      ['POST leave', false],
      ['PATCH employees/:id', true],
    ]);
  });

  it('recordFirst lets a failed write through, for the one caller that must refuse on it', async () => {
    const { svc } = build(async () => {
      throw new Error('db down');
    });
    await expect(svc.recordFirst(entry)).rejects.toThrow('db down');
  });

  it('translates page/pageSize into skip/take', async () => {
    const { svc, filter } = build();
    const out = await svc.list({ entity: 'payroll', page: 3, pageSize: 20 });
    expect(filter()).toMatchObject({ entity: 'payroll', skip: 40, take: 20 });
    expect(out.total).toBe(1);
  });

  /*
   * The trail stores an auth-service account id; the screen read it as the first eight
   * characters of a uuid. Each row now carries the name, asked of auth-service once per page.
   */
  describe('actorName', () => {
    const rows = [
      { id: 'a1', actorId: 'u1' },
      { id: 'a2', actorId: 'u1' },
      { id: 'a3', actorId: 'u-unknown' },
      { id: 'a4', actorId: null },
    ] as AuditLog[];
    const repo: AuditRepository = {
      write: async () => undefined,
      list: async () => ({ rows, total: 4 }),
      deleteBefore: async () => 0,
    };

    it('names each actor, null for an unknown account and for the system', async () => {
      const resolver = jest.fn(async () => new Map([['u1', 'Budi Fiktif']]));
      const out = await new AuditService(repo, resolver).list({ page: 1, pageSize: 20 });
      expect(resolver).toHaveBeenCalledWith(['u1', 'u1', 'u-unknown']);
      expect(out.rows.map((r) => r.actorName)).toEqual(['Budi Fiktif', 'Budi Fiktif', null, null]);
      // The row keeps every field it had: the name is added, nothing is renamed.
      expect(out.rows[0]).toMatchObject({ id: 'a1', actorId: 'u1' });
    });

    it('still lists the trail when nothing can name the actors', async () => {
      const out = await new AuditService(repo).list({ page: 1, pageSize: 20 });
      expect(out.rows.map((r) => r.actorName)).toEqual([null, null, null, null]);
    });
  });
});
