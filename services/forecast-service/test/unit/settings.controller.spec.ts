import { AuthenticatedUser } from '@hydromart/platform';

import { SettingsController } from '../../src/modules/settings.controller';
import { SettingsService } from '../../src/application/services/settings.service';

/**
 * The forecast model is a setting so it can be changed from the console. That is only true
 * if the write path is actually reachable — and only safe if a GLOBAL write, which moves
 * every depot at once, is refused to anyone without the capability for it.
 */
describe('forecast SettingsController', () => {
  const user = (role: string): AuthenticatedUser =>
    ({ sub: 'u-1', role, phone: '+620000000000' }) as AuthenticatedUser;

  const ownership = { ownedDepotIds: jest.fn(async () => ['depot-own']) };

  const service = () =>
    ({
      schema: jest.fn().mockResolvedValue({ defs: [], effective: {} }),
      put: jest.fn().mockResolvedValue(undefined),
      reset: jest.fn().mockResolvedValue(undefined),
    }) as unknown as SettingsService;

  it('reads the schema for a depot, and for no depot at all', async () => {
    const svc = service();
    const controller = new SettingsController(svc, ownership);
    await controller.schema('depot-1', user('HEAD_OFFICE'));
    await controller.schema(undefined, user('HEAD_OFFICE'));
    expect(svc.schema).toHaveBeenNthCalledWith(1, 'depot-1');
    expect(svc.schema).toHaveBeenNthCalledWith(2, null);
  });

  // With no depot named the view lists every depot's own value of a key. A franchise owner must
  // see their own depots' rows and not another franchisee's.
  it('cuts the network view to the depots of a depot-scoped reader', async () => {
    const svc = {
      schema: jest.fn().mockResolvedValue({
        defs: [],
        effective: {},
        overrides: {
          'forecast.demandModel': [
            { depotId: 'depot-own', value: 'moving-average' },
            { depotId: 'depot-other', value: 'seasonal' },
          ],
        },
      }),
    } as unknown as SettingsService;
    const owner = { ...user('FRANCHISE_OWNER'), depotIds: ['depot-own'] } as AuthenticatedUser;

    const out = await new SettingsController(svc, ownership).schema(undefined, owner);

    expect(out).toMatchObject({
      overrides: { 'forecast.demandModel': [{ depotId: 'depot-own', value: 'moving-average' }] },
    });
    expect(JSON.stringify(out)).not.toContain('seasonal');
  });

  it('writes a DEPOT override and records who wrote it', async () => {
    const svc = service();
    await new SettingsController(svc, ownership).put(
      { scope: 'DEPOT', depotId: 'depot-1', key: 'forecast.demandModel', value: 'moving-average' },
      user('HEAD_OFFICE'),
    );
    expect(svc.put).toHaveBeenCalledWith({
      scope: 'DEPOT',
      depotId: 'depot-1',
      key: 'forecast.demandModel',
      value: 'moving-average',
      updatedBy: 'u-1',
    });
  });

  it('refuses a GLOBAL write to a role without the capability — that one moves every depot', async () => {
    const svc = service();
    await expect(
      new SettingsController(svc, ownership).put(
        { scope: 'GLOBAL', key: 'forecast.demandModel', value: 'moving-average' },
        user('MANAGER'),
      ),
    ).rejects.toThrow();
    expect(svc.put).not.toHaveBeenCalled();
  });

  it('allows a GLOBAL write to a role that holds it', async () => {
    const svc = service();
    await new SettingsController(svc, ownership).put(
      { scope: 'GLOBAL', key: 'forecast.churnModel', value: 'recency-only' },
      user('SUPER_ADMIN'),
    );
    expect(svc.put).toHaveBeenCalledWith(expect.objectContaining({ scope: 'GLOBAL', depotId: null }));
  });

  it('resets a DEPOT override back to the parent scope', async () => {
    const svc = service();
    await new SettingsController(svc, ownership).reset(
      { scope: 'DEPOT', depotId: 'depot-1', key: 'forecast.demandModel' },
      user('HEAD_OFFICE'),
    );
    expect(svc.reset).toHaveBeenCalledWith('DEPOT', 'depot-1', 'forecast.demandModel', 'u-1');
  });

  it('applies the same capability check to a GLOBAL reset as to a GLOBAL write', async () => {
    const svc = service();
    await expect(
      new SettingsController(svc, ownership).reset({ scope: 'GLOBAL', key: 'forecast.demandModel' }, user('MANAGER')),
    ).rejects.toThrow();
    await new SettingsController(svc, ownership).reset(
      { scope: 'GLOBAL', key: 'forecast.demandModel' },
      user('SUPER_ADMIN'),
    );
    expect(svc.reset).toHaveBeenCalledWith('GLOBAL', null, 'forecast.demandModel', 'u-1');
  });

  // Owner decision 2026-09-17: HQ writes any depot, an owner only its own, depot staff none.
  it('lets a franchise owner write only a depot they own, and refuses depot staff', async () => {
    const svc = service();
    const body = { scope: 'DEPOT' as const, key: 'forecast.demandModel', value: 'moving-average' };
    await new SettingsController(svc, ownership).put({ ...body, depotId: 'depot-own' }, user('FRANCHISE_OWNER'));
    expect(svc.put).toHaveBeenCalledTimes(1);
    await expect(
      new SettingsController(svc, ownership).put({ ...body, depotId: 'depot-other' }, user('FRANCHISE_OWNER')),
    ).rejects.toThrow('kantor pusat');
    await expect(
      new SettingsController(svc, ownership).reset({ scope: 'DEPOT', key: 'forecast.demandModel' }, user('FRANCHISE_OWNER')),
    ).rejects.toThrow('kantor pusat');
    await expect(
      new SettingsController(svc, ownership).put({ ...body, depotId: 'depot-own' }, user('MANAGER')),
    ).rejects.toThrow('kantor pusat');
    expect(svc.put).toHaveBeenCalledTimes(1);
  });
});
