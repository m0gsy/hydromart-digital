import { BadRequestException } from '@nestjs/common';

import { HierarchyService } from '../../src/application/services/hierarchy.service';
import { InMemoryHierarchyRepository as FakeHierarchy } from '../support/fakes';

describe('HierarchyService.scopedDepotIds', () => {
  let repo: FakeHierarchy;
  let service: HierarchyService;

  // Two assistants of 11 depots each, one supervisor over both, one manager over the
  // supervisor — the shape the business actually described.
  beforeEach(() => {
    repo = new FakeHierarchy();
    service = new HierarchyService(repo);
    for (let i = 0; i < 11; i += 1) repo.assistantOfDepot.set(`a${i}`, 'asv-1');
    for (let i = 0; i < 11; i += 1) repo.assistantOfDepot.set(`b${i}`, 'asv-2');
    repo.assistantOfDepot.set('orphan', ''); // no assistant at all
    repo.superiors.set('asv-1', 'spv-1');
    repo.superiors.set('asv-2', 'spv-1');
    repo.superiors.set('spv-1', 'mgr-1');
  });

  it('gives an assistant supervisor exactly their own depots', async () => {
    const ids = await service.scopedDepotIds('asv-1', 'ASSISTANT_SUPERVISOR');
    expect(ids).toHaveLength(11);
    expect(ids).toContain('a0');
    expect(ids).not.toContain('b0');
  });

  it('gives a supervisor the union of both assistants — 22 depots', async () => {
    const ids = await service.scopedDepotIds('spv-1', 'SUPERVISOR');
    expect(ids).toHaveLength(22);
    expect(ids).toContain('a0');
    expect(ids).toContain('b10');
  });

  it('gives a manager everything under their supervisors', async () => {
    const ids = await service.scopedDepotIds('mgr-1', 'MANAGER');
    expect(ids).toHaveLength(22);
  });

  // A depot nobody supervises must not leak into the chain — HQ only.
  it('never includes an unassigned depot', async () => {
    for (const [id, role] of [
      ['asv-1', 'ASSISTANT_SUPERVISOR'],
      ['spv-1', 'SUPERVISOR'],
      ['mgr-1', 'MANAGER'],
    ] as const) {
      expect(await service.scopedDepotIds(id, role)).not.toContain('orphan');
    }
  });

  // A custom RESOLVED role has no place in the chain to walk from, so it sees exactly the
  // depots it was granted by hand and nothing inherited - even if the id collides with a
  // staff id that does sit in the chain.
  it('gives a custom role only its direct grants', async () => {
    expect(await service.scopedDepotIds('spv-1', 'C_kasir')).toEqual([]);
    repo.direct.set('spv-1', ['orphan']);
    expect(await service.scopedDepotIds('spv-1', 'C_kasir')).toEqual(['orphan']);
  });

  // A franchise owner sits beside the chain, not in it: their depots are the ones whose owner
  // row names them. Without this they resolve to NOTHING the moment the role is depot-scoped,
  // so an owner who runs two depots would be refused both.
  it('gives a franchise owner the depots they own', async () => {
    repo.owned.set('own-1', ['a0', 'orphan']);
    expect(await service.scopedDepotIds('own-1', 'FRANCHISE_OWNER')).toEqual(['a0', 'orphan']);
    expect(await service.scopedDepotIds('own-2', 'FRANCHISE_OWNER')).toEqual([]);
  });

  it('never lets an owner inherit a chain, even when the id collides with one', async () => {
    repo.owned.set('spv-1', ['orphan']);
    expect(await service.scopedDepotIds('spv-1', 'FRANCHISE_OWNER')).toEqual(['orphan']);
  });

  it('counts ownership for owners only', async () => {
    repo.owned.set('spv-1', ['orphan']);
    expect(await service.scopedDepotIds('spv-1', 'SUPERVISOR')).not.toContain('orphan');
  });

  it('adds a direct grant to an owner on top of what they own', async () => {
    repo.owned.set('own-1', ['a0']);
    repo.direct.set('own-1', ['orphan', 'a0']);
    const ids = await service.scopedDepotIds('own-1', 'FRANCHISE_OWNER');
    expect([...ids].sort()).toEqual(['a0', 'orphan']);
  });

  it('adds a direct grant on top of the walk, without duplicating an inherited depot', async () => {
    repo.direct.set('spv-1', ['orphan', 'a0']);
    const ids = await service.scopedDepotIds('spv-1', 'SUPERVISOR');
    expect(ids).toContain('orphan');
    expect(ids.filter((d) => d === 'a0')).toHaveLength(1);
    expect(ids).toHaveLength(23);
  });

  it('gives a direct grant even with no hierarchy at all', async () => {
    repo.direct.set('mgr-9', ['orphan']);
    expect(await service.scopedDepotIds('mgr-9', 'MANAGER')).toEqual(['orphan']);
  });

  // The two chain shapes fixed levels missed: each left a manager with an empty console.
  it("gives a manager the depot granted directly to a supervisor under them", async () => {
    repo.direct.set('spv-1', ['orphan']);
    expect(await service.scopedDepotIds('mgr-1', 'MANAGER')).toContain('orphan');
  });

  it('gives a manager the depots of an assistant who reports to them directly', async () => {
    repo.assistantOfDepot.set('c0', 'asv-3');
    repo.superiors.set('asv-3', 'mgr-1');
    const ids = await service.scopedDepotIds('mgr-1', 'MANAGER');
    expect(ids).toContain('c0');
    expect(ids).toHaveLength(23);
  });

  it('does not hand a supervisor what is granted to their manager', async () => {
    repo.direct.set('mgr-1', ['orphan']);
    expect(await service.scopedDepotIds('spv-1', 'SUPERVISOR')).not.toContain('orphan');
  });

  it('terminates on a cycle that slipped past the write check', async () => {
    repo.superiors.set('mgr-1', 'asv-1');
    const ids = await service.scopedDepotIds('mgr-1', 'MANAGER');
    expect(ids).toHaveLength(22);
  });

  it('returns nothing for an account with no assignment — never everything', async () => {
    expect(await service.scopedDepotIds('spv-9', 'SUPERVISOR')).toEqual([]);
    expect(await service.scopedDepotIds('nobody', 'KEPALA_DEPOT')).toEqual([]);
  });
});

describe('HierarchyService.setSuperior', () => {
  let repo: FakeHierarchy;
  let service: HierarchyService;

  beforeEach(() => {
    repo = new FakeHierarchy();
    service = new HierarchyService(repo);
  });

  it('records the link', async () => {
    await service.setSuperior('asv-1', 'spv-1', 'admin-1');
    expect(repo.superiors.get('asv-1')).toBe('spv-1');
  });

  it('refuses to make somebody their own superior', async () => {
    await expect(service.setSuperior('spv-1', 'spv-1', null)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  // A cycle would leave the resolver depending on its hop bound to terminate; reject it
  // at write time instead, where there is a human to tell.
  it('refuses a link that closes a loop', async () => {
    repo.superiors.set('spv-1', 'mgr-1');
    await expect(service.setSuperior('mgr-1', 'spv-1', null)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  // The chain is no longer three levels deep (kurir -> kepala depot -> asisten -> SPV ->
  // manager -> direktur), so a guard bounded by the resolver's hop count lets the long
  // ones through. Depth must not decide whether a cycle is caught.
  it('refuses a loop that closes above the fifth level', async () => {
    repo.superiors.set('e', 'f');
    repo.superiors.set('d', 'e');
    repo.superiors.set('c', 'd');
    repo.superiors.set('b', 'c');
    repo.superiors.set('a', 'b');
    await expect(service.setSuperior('f', 'a', null)).rejects.toBeInstanceOf(BadRequestException);
  });

  // A cycle already in the table (written before the guard existed) must not hang the walk.
  it('terminates on a pre-existing cycle instead of looping forever', async () => {
    repo.superiors.set('x', 'y');
    repo.superiors.set('y', 'x');
    await expect(service.setSuperior('z', 'x', null)).resolves.toBeUndefined();
  });

  it('clears a link and reports the shape back', async () => {
    await service.setSuperior('asv-1', 'spv-1', null);
    await service.grantDepot('asv-1', 'd9', null);
    expect(await service.describe('asv-1')).toMatchObject({
      superiorId: 'spv-1',
      directDepotIds: ['d9'],
    });
    await service.clearSuperior('asv-1');
    await service.revokeDepot('asv-1', 'd9');
    expect(await service.describe('asv-1')).toMatchObject({
      superiorId: null,
      directDepotIds: [],
    });
  });
});

describe('HierarchyService.overseersOfAssistant', () => {
  let repo: FakeHierarchy;
  let service: HierarchyService;

  beforeEach(() => {
    repo = new FakeHierarchy();
    service = new HierarchyService(repo);
    repo.superiors.set('asv-1', 'spv-1');
    repo.superiors.set('spv-1', 'mgr-1');
  });

  it('is the assistant and everyone above them, nearest first', async () => {
    expect(await service.overseersOfAssistant('asv-1')).toEqual(['asv-1', 'spv-1', 'mgr-1']);
  });

  it('is empty for a depot with no assistant supervisor', async () => {
    expect(await service.overseersOfAssistant(null)).toEqual([]);
  });

  it('stops at the top of the line', async () => {
    expect(await service.overseersOfAssistant('mgr-1')).toEqual(['mgr-1']);
  });

  it('survives a loop already in the data', async () => {
    repo.superiors.set('mgr-1', 'asv-1');
    expect(await service.overseersOfAssistant('asv-1')).toEqual(['asv-1', 'spv-1', 'mgr-1']);
  });

  it('is bounded even for a very long line', async () => {
    for (let i = 0; i < 30; i += 1) repo.superiors.set(`n${i}`, `n${i + 1}`);
    expect((await service.overseersOfAssistant('n0')).length).toBeLessThanOrEqual(8);
  });
});
