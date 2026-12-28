import { ResellerPhotoRetentionService } from '../../src/application/services/reseller-photo-retention.service';

const CUTOFF = new Date('2026-11-28T00:00:00.000Z');

function build(rows: { customerId: string; photoUrl: string }[]) {
  const repo = { findStoppedWithPhoto: jest.fn().mockResolvedValue(rows), clearPhoto: jest.fn() };
  const storage = { remove: jest.fn().mockResolvedValue(undefined) };
  return { repo, storage, service: new ResellerPhotoRetentionService(repo as never, storage as never) };
}

describe('ResellerPhotoRetentionService (F-018)', () => {
  it('deletes the object before it forgets which object it was', async () => {
    const { repo, storage, service } = build([
      { customerId: 'c1', photoUrl: 'https://cdn.example/resellers/a.jpg' },
      // Typed by hand before uploads existed: nothing of ours to delete, only the pointer to drop.
      { customerId: 'c2', photoUrl: 'https://elsewhere.example/b.jpg' },
    ]);
    await expect(service.purgeStoppedBefore(CUTOFF)).resolves.toEqual({ purged: 2 });
    expect(repo.findStoppedWithPhoto).toHaveBeenCalledWith(CUTOFF);
    expect(storage.remove.mock.calls).toEqual([['resellers/a.jpg']]);
    expect(repo.clearPhoto.mock.calls).toEqual([
      ['c1', 'https://cdn.example/resellers/a.jpg'],
      ['c2', 'https://elsewhere.example/b.jpg'],
    ]);
    expect(storage.remove.mock.invocationCallOrder[0]).toBeLessThan(repo.clearPhoto.mock.invocationCallOrder[0]);
  });

  it('keeps the pointer of a photo it could not delete, does the rest, and reports a failure', async () => {
    const { repo, storage, service } = build([
      { customerId: 'c1', photoUrl: 'https://cdn.example/resellers/a.jpg' },
      { customerId: 'c2', photoUrl: 'https://cdn.example/resellers/b.jpg' },
    ]);
    storage.remove.mockRejectedValueOnce(new Error('bucket away'));
    await expect(service.purgeStoppedBefore(CUTOFF)).rejects.toThrow('1 agen photo(s) could not be purged (1 were)');
    expect(repo.clearPhoto.mock.calls).toEqual([['c2', 'https://cdn.example/resellers/b.jpg']]);
  });
});
