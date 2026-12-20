import { CAPABILITY_KEY, IS_PUBLIC_KEY } from '@hydromart/platform';

import { HoldReconcileController } from '../../src/modules/hold-reconcile.controller';

describe('HoldReconcileController (INV-2)', () => {
  it('runs one round and answers what it did', async () => {
    const round = { orders: 3, released: 2, kept: 1, stuck: 0, failed: 0, capped: false, ok: true };
    const holds = { reconcile: jest.fn().mockResolvedValue(round) };

    await expect(new HoldReconcileController(holds as never).reconcile()).resolves.toBe(round);

    expect(holds.reconcile).toHaveBeenCalledTimes(1);
  });

  // The scheduler has no person behind it: the route has to open to the internal key alone, and a
  // capability or role on it would turn every tick into a 403 (scripts/check-scheduler-routes.mjs).
  it('is POST inventory/internal/reconcile-holds, open to the internal key only', () => {
    const handler = HoldReconcileController.prototype.reconcile;

    expect(Reflect.getMetadata('path', HoldReconcileController)).toBe('inventory');
    expect(Reflect.getMetadata('method', handler)).toBe(1); // POST
    expect(Reflect.getMetadata('path', handler)).toBe('internal/reconcile-holds');
    expect(Reflect.getMetadata('__guards__', handler).map((g: { name: string }) => g.name)).toEqual([
      'InternalAuthGuard',
    ]);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata(CAPABILITY_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata('__httpCode__', handler)).toBe(200);
  });
});
