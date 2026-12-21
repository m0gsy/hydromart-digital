import { AuthAuditMutationSink } from '../../src/infrastructure/audit-mutation.sink';
import { AuditService } from '../../src/application/services/audit.service';

/**
 * CA-2-67: who changed the RBAC matrix, and who granted somebody a role, reached no trail
 * at all — the only actions ever recorded were login, OTP and token events.
 *
 * This sink writes to the table directly rather than posting to this service's own ingest,
 * so what these assert is the mapping onto the row: the actor lands in the column the
 * console filters on, and the target survives into the metadata.
 */
describe('AuthAuditMutationSink (CA-2-67)', () => {
  const make = () => {
    const entries: unknown[] = [];
    const audit = { record: jest.fn(async (e: unknown) => void entries.push(e)) };
    return { entries, sink: new AuthAuditMutationSink(audit as unknown as AuditService) };
  };

  it('writes a role change against the acting account', async () => {
    const { entries, sink } = make();
    await sink.record({
      action: 'access.matrix.changed',
      actorId: 'u-7',
      target: 'settingsGlobal',
      metadata: { params: {} },
    });

    expect(entries).toEqual([
      {
        // Accounts and staff share one table, so the trail's actor column is `customerId`.
        customerId: 'u-7',
        action: 'auth.access.matrix.changed',
        success: true,
        ipAddress: null,
        userAgent: null,
        metadata: { params: {}, target: 'settingsGlobal' },
      },
    ]);
  });

  it('carries the address, the browser and the kind the recorder knows', async () => {
    const { entries, sink } = make();
    await sink.record({
      action: 'inventory.changed',
      actorId: 'u-7',
      ip: '203.0.113.9',
      userAgent: 'Hydromart/1.23',
      kind: 'CHANGE',
    });
    await sink.record({ action: 'walk-in.quote.created', actorId: 'u-7', kind: 'VIEW' });
    expect(entries[0]).toMatchObject({ ipAddress: '203.0.113.9', userAgent: 'Hydromart/1.23', kind: 'CHANGE' });
    expect(entries[1]).toMatchObject({ kind: 'VIEW', ipAddress: null });
  });

  it('keeps a refused change, and a system actor, as they are', async () => {
    const { entries, sink } = make();
    await sink.record({ action: 'staff.invite.created', success: false });

    expect(entries[0]).toMatchObject({
      customerId: null,
      action: 'auth.staff.invite.created',
      success: false,
      metadata: {},
    });
  });

  // HD-2: record() swallows a failed write; the strict write the AI web path uses must not.
  it('recordOrThrow writes the same row through ingest and lets a failure through', async () => {
    const ingest = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('db down'));
    const sink = new AuthAuditMutationSink({ ingest } as unknown as AuditService);
    await sink.recordOrThrow({ action: 'access.matrix.changed.requested', actorId: 'u-7', target: 'x' });
    expect(ingest).toHaveBeenCalledWith({
      actorId: 'u-7',
      action: 'auth.access.matrix.changed.requested',
      target: 'x',
      success: true,
      metadata: undefined,
    });
    await expect(sink.recordOrThrow({ action: 'a' })).rejects.toThrow('db down');
  });
});
