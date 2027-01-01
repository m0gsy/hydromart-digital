import { Logger } from '@nestjs/common';
import { loadDepotOverrides, loadOverrides } from '@hydromart/access';

import { NotificationService } from '../../src/application/services/notification.service';
import { PushService } from '../../src/application/services/push.service';
import { ApproverDirectoryPort } from '../../src/application/ports/approver-directory.port';
import { PushPayload } from '../../src/application/ports/push-sender.port';
import { destinationFor } from '../../src/domain/notification-destination';
import { NotificationEvent, templateFor } from '../../src/domain/notification-event';
import { ApproverDirectoryHttpAdapter } from '../../src/infrastructure/http/approver-directory.http.adapter';
import { CrmConfigService } from '../../src/config/crm-config.service';
import { InMemoryNotificationRepository } from '../support/fakes';

const REFUND = { paymentId: 'p-1', amount: 'Rp 150.000' };

/*
 * Flow 6b (plan PR-6, owner: "masing-masing ke penyetujunya"): a decision event wakes the
 * accounts that may make it — the depot's own staff and overseers holding the capability, and
 * the network roles holding it — never the whole depot roster.
 */

const ROLES: Record<string, string> = {
  'kd-1': 'KEPALA_DEPOT',
  'op-1': 'STAFF_DEPOT',
  'cr-1': 'STAFF_DEPOT',
  'mg-1': 'MANAGER',
  'as-1': 'ASSISTANT_SUPERVISOR',
  'fi-1': 'FINANCE',
  'ho-1': 'HEAD_OFFICE',
  'sa-1': 'SUPER_ADMIN',
  'ow-1': 'FRANCHISE_OWNER',
};

function build(
  directory?: Partial<ApproverDirectoryPort>,
  overseersOfDepot: (depotId: string) => Promise<string[]> = async () => ['mg-1'],
) {
  const pushed: { id: string; payload: PushPayload }[] = [];
  const push = {
    sendToCustomer: async (id: string, payload: PushPayload) => {
      pushed.push({ id, payload });
      return { devices: 1, delivered: 1 };
    },
  } as unknown as PushService;
  const byRoles = jest.fn(async (roles: readonly string[]) =>
    Object.entries(ROLES)
      .filter(([, r]) => roles.includes(r))
      .map(([id]) => id),
  );
  const approvers: ApproverDirectoryPort = {
    staffIdsByRoles: byRoles,
    rolesOf: async (ids) => new Map(ids.filter((i) => ROLES[i]).map((i) => [i, ROLES[i]!])),
    profileOf: async () => null,
    ...directory,
  };
  const repo = new InMemoryNotificationRepository();
  const service = new NotificationService(
    repo,
    push,
    undefined,
    { staffIdsForDepot: async () => ['kd-1', 'op-1', 'cr-1'] },
    undefined,
    { overseersOfDepot },
    undefined,
    approvers,
  );
  return { service, pushed, repo, byRoles };
}

const settle = (service: NotificationService, depotId: string | null = 'dep-1') =>
  service.notify(
    NotificationEvent.COURIER_SETTLEMENT_SUBMITTED,
    '+62800',
    { amount: 'Rp 150.000', variance: '-Rp 5.000', settlementId: 'st-1' },
    null,
    depotId,
  );
const drain = () => new Promise((r) => setImmediate(r));

afterEach(() => loadDepotOverrides([]));

describe('a decision event goes to the accounts that may decide it', () => {
  it('wakes courierSettle holders at the depot, above it and network-wide; not operators or couriers', async () => {
    const { service, pushed, byRoles } = build();
    await settle(service);
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['fi-1', 'kd-1', 'mg-1']);
    // Only the network-wide roles are looked up by role, and not the superuser: it holds every
    // capability and owns no queue. Depot roles come from the roster.
    expect([...(byRoles.mock.calls[0]![0] as string[])].sort()).toEqual(['FINANCE']);
    expect(pushed[0]!.payload.url).toBe('/dashboard/settlements?id=st-1&depot=dep-1');
  });

  it('still wakes the roster and the network roles when the overseers cannot be read, and says why', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { service, pushed } = build(undefined, async () => {
      throw new Error('depot-service down');
    });
    await settle(service);
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['fi-1', 'kd-1']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Overseers of depot dep-1 could not be read: depot-service down'));
    warn.mockRestore();
  });

  it('honours a per-depot DENY, as the route would', async () => {
    loadDepotOverrides([{ capability: 'courierSettle', roleKey: 'KEPALA_DEPOT', depotId: 'dep-1', effect: 'DENY' }]);
    const { service, pushed } = build();
    await settle(service);
    await drain();
    expect(pushed.map((p) => p.id)).not.toContain('kd-1');
  });

  it('reaches head office for a price change, which no depot role decides', async () => {
    const { service, pushed } = build();
    await service.notify(
      NotificationEvent.PRICE_OVERRIDE_PROPOSED,
      '+62800',
      { depot: 'Depot A', count: '2', product: 'Galon, …' },
      null,
      'dep-1',
    );
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['ho-1']);
    expect(pushed[0]!.payload.url).toBe('/hq/pricing');
  });

  // Flow 6b-2: a courier's expense claim (expenseApprove) and a refund in the HQ queue (refundQueue).
  it('sends an expense claim to the manager above the depot and finance, not the depot head', async () => {
    const { service, pushed } = build();
    await service.notify(
      NotificationEvent.EXPENSE_CLAIM_SUBMITTED,
      '+62800',
      { claimId: 'cl-1', amount: 'Rp 90.000', category: 'FUEL' },
      null,
      'dep-1',
    );
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['fi-1', 'mg-1']);
    expect(pushed[0]!.payload.url).toBe('/dashboard/expense-claims?id=cl-1&depot=dep-1');
  });

  // Owner decision 2027-01-01: at a company depot these are the assistant supervisor's alone to decide.
  it.each([
    [NotificationEvent.EXPENSE_CLAIM_SUBMITTED, { claimId: 'cl-1', amount: 'Rp 40.000', category: 'FUEL' }],
    [NotificationEvent.LEAVE_SUBMITTED, { name: 'Budi', type: 'cuti tahunan', from: '4 Januari 2027', to: '5 Januari 2027', leaveId: 'l-1' }],
  ])('sends %s to the assistant supervisor of a depot that has one, and nobody else', async (event, vars) => {
    const { service, pushed } = build(undefined, async () => ['as-1', 'mg-1']);
    await service.notify(event, '+62800', vars as unknown as Record<string, string>, null, 'dep-1');
    await drain();
    expect(pushed.map((p) => p.id)).toEqual(['as-1']);
  });

  it('sends a kasbon and a borrow request at a company depot to its assistant supervisor alone', async () => {
    // As on production: the matrix gives the assistant supervisor and the managers employeeAssign too.
    loadOverrides({ employeeAssign: ['ASSISTANT_SUPERVISOR', 'MANAGER', 'HR', 'SUPER_ADMIN'] });
    try {
      for (const event of [NotificationEvent.LOAN_REQUEST_SUBMITTED, NotificationEvent.STAFF_BORROW_REQUESTED]) {
        const { service, pushed } = build(undefined, async () => ['as-1', 'mg-1']);
        await service.notify(event, '+62800', { name: 'Sari' }, null, 'dep-1');
        await drain();
        expect(pushed.map((p) => p.id)).toEqual(['as-1']);
      }
      // No assistant above the depot: everybody who may answer hears of it.
      const { service, pushed } = build(undefined, async () => ['mg-1']);
      await service.notify(NotificationEvent.STAFF_BORROW_REQUESTED, '+62800', { name: 'Sari' }, null, 'dep-1');
      await drain();
      expect(pushed.map((p) => p.id)).toContain('mg-1');
      expect(pushed.map((p) => p.id)).not.toContain('as-1');
    } finally {
      loadOverrides({});
    }
  });

  it('also tells the super admins about a claim above what the assistant supervisor may approve', async () => {
    const { service, pushed } = build(undefined, async () => ['as-1', 'mg-1']);
    const vars = { claimId: 'cl-1', amount: 'Rp 80.000', category: 'FUEL', aboveAssistant: 'true' };
    await service.notify(NotificationEvent.EXPENSE_CLAIM_SUBMITTED, '+62800', vars, null, 'dep-1');
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['as-1', 'sa-1']);
  });

  it('leaves a franchise depot as it was: its owner is told, and an assistant recorded there is not', async () => {
    const { service, pushed } = build(undefined, async () => ['as-1', 'mg-1', 'ow-1']);
    const vars = { claimId: 'cl-1', amount: 'Rp 80.000', category: 'FUEL', aboveAssistant: 'true' };
    await service.notify(NotificationEvent.EXPENSE_CLAIM_SUBMITTED, '+62800', vars, null, 'dep-1');
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['fi-1', 'mg-1', 'ow-1']);
  });

  it('sends a refund waiting in the HQ queue to finance', async () => {
    const { service, pushed } = build();
    await service.notify(NotificationEvent.REFUND_REQUESTED, '+62800', { paymentId: 'p-1', amount: 'Rp 150.000' });
    await drain();
    expect(pushed.map((p) => p.id)).toEqual(['fi-1']);
    expect(pushed[0]!.payload.url).toBe('/hq/refunds');
  });

  // Owner decision 2026-12-29: a franchise owner decides the refunds of their own depot.
  const asked = (service: NotificationService, depotId: string | null) =>
    service.notify(NotificationEvent.REFUND_REQUESTED, '+62800', REFUND, null, depotId);

  it("tells the depot's owner about a refund there, beside finance, and not the manager above it", async () => {
    const { service, pushed } = build(undefined, async (depot) => (depot === 'dep-1' ? ['mg-1', 'ow-1'] : ['mg-1']));
    await asked(service, 'dep-1');
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['fi-1', 'ow-1']);
    expect(pushed[0]!.payload.url).toBe('/dashboard/refunds?depot=dep-1');

    // Another depot's refund is not theirs, and neither is one whose depot is not known.
    pushed.length = 0;
    await asked(service, 'dep-2');
    await asked(service, null);
    await drain();
    expect(pushed.map((p) => p.id)).toEqual(['fi-1', 'fi-1']);
  });

  it('still tells finance when the overseers cannot be read', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { service, pushed } = build(undefined, async () => {
      throw new Error('depot-service down');
    });
    await asked(service, 'dep-1');
    await drain();
    expect(pushed.map((p) => p.id)).toEqual(['fi-1']);
    warn.mockRestore();
  });

  it('does not tell an owner whose own-money capability was taken away at that depot', async () => {
    loadDepotOverrides([{ capability: 'ownerMoney', roleKey: 'FRANCHISE_OWNER', depotId: 'dep-1', effect: 'DENY' }]);
    const { service, pushed } = build(undefined, async () => ['ow-1']);
    await asked(service, 'dep-1');
    await drain();
    expect(pushed.map((p) => p.id)).toEqual(['fi-1']);
  });

  it("shows a refund's row to finance everywhere and to an owner only at their own depot", async () => {
    const { service } = build();
    await asked(service, 'dep-1');
    await asked(service, null);
    const rows = async (role: string, depots?: string[]) =>
      (await service.listOpsFeed('x', depots, 50, role)).map((r) => r.depotId);
    expect((await rows('FINANCE')).sort()).toEqual(['dep-1', null]);
    expect(await rows('FRANCHISE_OWNER', ['dep-1'])).toEqual(['dep-1']);
    expect(await rows('FRANCHISE_OWNER', ['dep-2'])).toEqual([]);
    expect(await rows('KEPALA_DEPOT', ['dep-1'])).toEqual([]);
    expect(await rows('MANAGER', ['dep-1'])).toEqual([]);
  });

  it('works for a decision with no depot, and when the overseers cannot be read', async () => {
    const pushed: string[] = [];
    const service = new NotificationService(
      new InMemoryNotificationRepository(),
      { sendToCustomer: async (id: string) => void pushed.push(id) } as unknown as PushService,
      undefined,
      undefined,
      undefined,
      {
        overseersOfDepot: async () => {
          throw new Error('depot down');
        },
      },
      undefined,
      {
        staffIdsByRoles: async () => ['ho-1'],
        rolesOf: async (ids) => new Map(ids.map((i) => [i, ROLES[i] ?? 'STAFF_DEPOT'])),
        profileOf: async () => null,
      },
    );
    await service.notify(NotificationEvent.PRICE_OVERRIDE_PROPOSED, '+62800', { depot: 'A', count: '1', product: 'G' });
    await service.notify(NotificationEvent.COURIER_SETTLEMENT_SUBMITTED, '+62800', {}, null, 'dep-1');
    await drain();
    expect(pushed.sort()).toEqual(['ho-1']);
  });

  it('wakes nobody without a directory, and pushes nothing for a depot alert with no roster', async () => {
    const pushed: string[] = [];
    const push = { sendToCustomer: async (id: string) => void pushed.push(id) } as unknown as PushService;
    const service = new NotificationService(new InMemoryNotificationRepository(), push);
    await settle(service);
    await service.notify(NotificationEvent.STOCK_LOW, '+62800', {}, null, 'dep-1');
    await drain();
    expect(pushed).toEqual([]);
  });

  // Review: the depot feed is read by everyone at the depot; a decision's row is for those who
  // may make it (a courier's shortfall is not the other couriers' business).
  it('shows a decision row only to readers holding its capability', async () => {
    const { service } = build();
    await settle(service);
    await service.notify(NotificationEvent.STOCK_LOW, '+62800', {}, null, 'dep-1');
    const events = async (role?: string) =>
      (await service.listOpsFeed('x', ['dep-1'], 50, role)).map((r) => r.event).sort();
    expect(await events('STAFF_DEPOT')).toEqual(['STOCK_LOW']);
    expect(await events('KEPALA_DEPOT')).toEqual(['COURIER_SETTLEMENT_SUBMITTED', 'STOCK_LOW']);
    expect(await events()).toEqual(['COURIER_SETTLEMENT_SUBMITTED', 'STOCK_LOW']);
    expect(await service.markAllOpsRead('x', ['dep-1'], 50, 'STAFF_DEPOT')).toBe(1);
  });

  it('keeps the row in the feed and wakes nobody when the directory cannot be read', async () => {
    const { service, pushed, repo } = build({
      staffIdsByRoles: async () => {
        throw new Error('auth down');
      },
    });
    await settle(service);
    await drain();
    expect(pushed).toEqual([]);
    expect(repo.records[0]).toMatchObject({ event: 'COURIER_SETTLEMENT_SUBMITTED', depotId: 'dep-1' });
  });

  it('has copy in both languages and a screen to open', () => {
    expect(templateFor(NotificationEvent.COURIER_SETTLEMENT_SUBMITTED, 'id')).toMatch(/Setoran/);
    expect(templateFor(NotificationEvent.PRICE_OVERRIDE_PROPOSED, 'en')).toMatch(/Pricing/);
    expect(destinationFor(NotificationEvent.COURIER_SETTLEMENT_SUBMITTED, {})).toBe('/dashboard/settlements');
  });
});

describe('ApproverDirectoryHttpAdapter', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const config = { authServiceUrl: 'http://auth', internalServiceKey: 'k' } as unknown as CrmConfigService;

  it('asks auth for role holders and resolves roles 200 ids at a time', async () => {
    const calls: { url: string; body: unknown }[] = [];
    global.fetch = jest.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ url, body });
      if (url.endsWith('staff/by-roles')) return { ok: true, json: async () => ({ ids: ['a', 7, 'b'] }) };
      return { ok: true, json: async () => body.ids.map((id: string) => ({ id, role: 'FINANCE' })) };
    }) as never;
    const adapter = new ApproverDirectoryHttpAdapter(config);
    expect(await adapter.staffIdsByRoles(['FINANCE'])).toEqual(['a', 'b']);
    expect(await adapter.staffIdsByRoles([])).toEqual([]);
    const ids = Array.from({ length: 250 }, (_, i) => `id-${i}`);
    const roles = await adapter.rolesOf(ids);
    expect(roles.size).toBe(250);
    expect(calls.filter((c) => c.url.endsWith('customers/by-ids')).map((c) => (c.body as { ids: string[] }).ids.length)).toEqual([200, 50]);
    expect(calls[0]!.url).toBe('http://auth/api/v1/auth/internal/staff/by-roles');
  });

  it('does not count a suspended or deleted account as anybody, and takes one with no status as active', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => [
        { id: 'a', role: 'MANAGER', status: 'ACTIVE' },
        { id: 'b', role: 'MANAGER', status: 'SUSPENDED' },
        { id: 'c', role: 'MANAGER', status: 'DELETED' },
        { id: 'd', role: 'MANAGER' },
      ],
    })) as never;
    const roles = await new ApproverDirectoryHttpAdapter(config).rolesOf(['a', 'b', 'c', 'd']);
    expect([...roles.keys()]).toEqual(['a', 'd']);
  });

  it('reads past junk in an answer instead of trusting its shape', async () => {
    global.fetch = jest.fn(async (url: string) => ({
      ok: true,
      json: async () => (url.endsWith('staff/by-roles') ? { ids: 'nope' } : [null, { id: 1, role: 'X' }, { id: 'a', role: 'FINANCE' }]),
    })) as never;
    const adapter = new ApproverDirectoryHttpAdapter(config);
    expect(await adapter.staffIdsByRoles(['FINANCE'])).toEqual([]);
    expect([...(await adapter.rolesOf(['a', 'b']))]).toEqual([['a', 'FINANCE']]);
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ not: 'a list' }) })) as never;
    expect((await new ApproverDirectoryHttpAdapter(config).rolesOf(['a'])).size).toBe(0);
  });

  it('throws when it cannot ask, so the caller can say so', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 503 })) as never;
    await expect(new ApproverDirectoryHttpAdapter(config).staffIdsByRoles(['FINANCE'])).rejects.toThrow(/503/);
    await expect(
      new ApproverDirectoryHttpAdapter({ authServiceUrl: '', internalServiceKey: '' } as never).rolesOf(['x']),
    ).rejects.toThrow(/missing/);
  });
});
