import { NotificationService } from '../../src/application/services/notification.service';
import { PushService } from '../../src/application/services/push.service';
import { ApproverDirectoryPort } from '../../src/application/ports/approver-directory.port';
import { PushPayload } from '../../src/application/ports/push-sender.port';
import { NotificationEvent } from '../../src/domain/notification-event';
import { InMemoryNotificationRepository } from '../support/fakes';

/*
 * Leave, kasbon and a depot approval used to be filed once per person, for the one supervisor the
 * sender found. They are filed once, with the depot, and reach everybody who may decide them:
 * the depot's overseers (its owners included) and the network roles holding the capability.
 */

const ROLES: Record<string, string> = {
  'kd-1': 'KEPALA_DEPOT',
  'op-1': 'STAFF_DEPOT',
  'as-1': 'ASSISTANT_SUPERVISOR',
  'mg-1': 'MANAGER',
  'ow-1': 'FRANCHISE_OWNER',
  'hr-1': 'HR',
  'ho-1': 'HEAD_OFFICE',
  'fi-1': 'FINANCE',
  'sa-1': 'SUPER_ADMIN',
};

function build(opts: { roles?: Record<string, string>; leaveScreen?: boolean } = {}) {
  const roles = opts.roles ?? ROLES;
  const pushed: { id: string; payload: PushPayload }[] = [];
  const push = {
    sendToCustomer: async (id: string, payload: PushPayload) => {
      pushed.push({ id, payload });
      return { devices: 2, delivered: 1 };
    },
  } as unknown as PushService;
  const approvers: ApproverDirectoryPort = {
    staffIdsByRoles: async (wanted) =>
      Object.entries(roles)
        .filter(([, r]) => wanted.includes(r))
        .map(([id]) => id),
    rolesOf: async (ids) => new Map(ids.filter((i) => roles[i]).map((i) => [i, roles[i]!])),
    profileOf: async () => null,
  };
  const repo = new InMemoryNotificationRepository();
  const service = new NotificationService(
    repo,
    push,
    undefined,
    { staffIdsForDepot: async () => ['kd-1', 'op-1'] },
    undefined,
    // The chain above the depot, and its owner (depot-service answers both).
    { overseersOfDepot: async () => ['as-1', 'mg-1', 'ow-1'] },
    { leaveScreenLive: async () => opts.leaveScreen ?? false } as never,
    approvers,
  );
  return { service, pushed, repo };
}

const drain = () => new Promise((r) => setImmediate(r));

const leave = (service: NotificationService, vars: Record<string, string> = {}, depot: string | null = 'dep-1') =>
  service.notify(
    NotificationEvent.LEAVE_SUBMITTED,
    '+62811',
    { name: 'Sari', type: 'cuti tahunan', from: '6 Juli 2026', to: '8 Juli 2026', leaveId: 'lv-1', ...vars },
    null,
    depot,
  );

describe('a leave request reaches everyone who may decide it', () => {
  it('wakes the manager, the owner and HR, not the depot staff or finance, and files one row for the depot', async () => {
    const { service, pushed, repo } = build();
    await leave(service);
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['hr-1', 'mg-1', 'ow-1']);
    expect(repo.records).toHaveLength(1);
    expect(repo.records[0]).toMatchObject({ customerId: null, depotId: 'dep-1', event: NotificationEvent.LEAVE_SUBMITTED });
  });

  it('keeps the applicant out of the push when they are one of the deciders', async () => {
    const { service, pushed } = build();
    await leave(service, { notFor: 'mg-1' });
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['hr-1', 'ow-1']);
  });

  it('opens the request itself once the leave screen is live, and the inbox until then', async () => {
    const live = build({ leaveScreen: true });
    await leave(live.service);
    await drain();
    expect(live.pushed[0]!.payload.url).toBe('/hr/leave?id=lv-1');
    expect(live.repo.records[0]!.destination).toBe('/hr/leave?id=lv-1');

    const held = build({ leaveScreen: false });
    await leave(held.service);
    await drain();
    expect(held.pushed[0]!.payload.url).toBe('/notifications');
  });

  it('holds stage two behind the same leave-screen brake as stage one', async () => {
    const waiting = (service: NotificationService) =>
      service.notify(
        NotificationEvent.LEAVE_WAITING_HR,
        '+62811',
        { name: 'Sari', type: 'cuti tahunan', from: '6 Juli', to: '8 Juli', leaveId: 'lv-1' },
        null,
        'dep-1',
      );
    const live = build({ leaveScreen: true });
    await waiting(live.service);
    await drain();
    expect(live.pushed[0]!.payload.url).toBe('/hr/leave?id=lv-1');
    expect(live.repo.records[0]!.destination).toBe('/hr/leave?id=lv-1');

    const held = build({ leaveScreen: false });
    await waiting(held.service);
    await drain();
    expect(held.pushed[0]!.payload.url).toBe('/notifications');
  });

  it('carries the notification id on every push, so a tap can open its detail', async () => {
    const { service, pushed, repo } = build();
    await leave(service);
    await drain();
    expect(pushed.length).toBeGreaterThan(0);
    for (const p of pushed) expect(p.payload.n).toBe(repo.records[0]!.id);
  });

  it('records how many devices the push went to and how many it arrived on', async () => {
    const { service, repo } = build();
    await leave(service);
    await drain();
    await drain();
    // three recipients, two devices each, one arrived on each
    expect(repo.records[0]).toMatchObject({ devices: 6, delivered: 3 });
  });

  it('records zero when nobody could be woken, so the HQ list can say so', async () => {
    const { service, repo } = build({ roles: { 'kd-1': 'KEPALA_DEPOT' } });
    await leave(service);
    await drain();
    expect(repo.records[0]).toMatchObject({ devices: 0, delivered: 0 });
  });
});

describe('stage two of a leave request goes to HR', () => {
  const waiting = (service: NotificationService, notFor?: string) =>
    service.notify(
      NotificationEvent.LEAVE_WAITING_HR,
      '+62811',
      { name: 'Sari', type: 'cuti tahunan', from: '6 Juli', to: '8 Juli', leaveId: 'lv-1', ...(notFor ? { notFor } : {}) },
      null,
      'dep-1',
    );

  it('tells HR, and not the managers and head office who also hold hrAdmin', async () => {
    const { service, pushed } = build();
    await waiting(service);
    await drain();
    expect(pushed.map((p) => p.id)).toEqual(['hr-1']);
  });

  it('falls back to the other holders of hrAdmin when there is no HR account, minus whoever signed stage one', async () => {
    const { service, pushed } = build({ roles: { 'mg-1': 'MANAGER', 'ho-1': 'HEAD_OFFICE', 'kd-1': 'KEPALA_DEPOT' } });
    await waiting(service, 'ho-1');
    await drain();
    // Defaults: hrAdmin is HR, HEAD_OFFICE, DIREKTUR, SUPER_ADMIN. The manager is not one of them here.
    expect(pushed.map((p) => p.id)).toEqual([]);
    const live = build({ roles: { 'ho-1': 'HEAD_OFFICE', 'dr-1': 'DIREKTUR' } });
    await waiting(live.service, 'ho-1');
    await drain();
    expect(live.pushed.map((p) => p.id)).toEqual(['dr-1']);
  });
});

describe('a kasbon request and a depot approval', () => {
  // This fake depot has an owner, so it is a franchise: the assistant recorded above it decides nothing.
  it('send a kasbon at a franchise depot to the managers, the owner and HR', async () => {
    const { service, pushed } = build();
    await service.notify(
      NotificationEvent.LOAN_REQUEST_SUBMITTED,
      '+62811',
      { name: 'Budi', amount: '500.000' },
      null,
      'dep-1',
    );
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['hr-1', 'mg-1', 'ow-1']);
    expect(pushed[0]!.payload.url).toBe('/hr/loans/requests');
  });

  it('send a depot approval to the manager and the owner, not to the assistant who cannot decide it', async () => {
    const { service, pushed } = build();
    await service.notify(
      NotificationEvent.APPROVAL_REQUESTED,
      '+62811',
      { title: 'Selisih COD', depot: 'Depot A', amount: 'Rp 50.000', approvalId: 'ap-1', notFor: 'kd-1' },
      null,
      'dep-1',
    );
    await drain();
    expect(pushed.map((p) => p.id).sort()).toEqual(['mg-1', 'ow-1']);
    expect(pushed[0]!.payload.url).toBe('/m/manager/approvals/detail?id=ap-1');
  });
});

describe('the feed shows a decision to the people who may make it', () => {
  it('shows an unaddressed leave request to the manager and HR of that depot only', async () => {
    const { service } = build();
    await leave(service);
    await drain();
    const asManager = await service.listOpsFeed('mg-1', ['dep-1'], undefined, 'MANAGER');
    const asHr = await service.listOpsFeed('hr-1', undefined, undefined, 'HR');
    const asFinance = await service.listOpsFeed('fi-1', undefined, undefined, 'FINANCE');
    const elsewhere = await service.listOpsFeed('mg-9', ['dep-9'], undefined, 'MANAGER');
    expect(asManager.map((n) => n.event)).toEqual([NotificationEvent.LEAVE_SUBMITTED]);
    expect(asHr.map((n) => n.event)).toEqual([NotificationEvent.LEAVE_SUBMITTED]);
    expect(asFinance).toEqual([]);
    expect(elsewhere).toEqual([]);
  });

  it('keeps the leave of somebody with no depot from a manager of one, and shows it to HR', async () => {
    const { service, repo } = build();
    await leave(service, {}, null);
    await drain();
    const id = repo.records[0]!.id;
    // A manager is tied to depots: a row that names none is not one of theirs, and they cannot decide it either.
    expect(await service.listOpsFeed('mg-1', ['dep-1'], undefined, 'MANAGER')).toEqual([]);
    expect(await service.getOps(id, 'mg-1', ['dep-1'], 'MANAGER')).toBeNull();
    expect(await service.markOpsRead(id, 'mg-1', ['dep-1'], 'MANAGER')).toBeNull();
    expect(await service.markAllOpsRead('mg-1', ['dep-1'], 50, 'MANAGER')).toBe(0);
    // HR reads every depot, and the row with it.
    expect((await service.listOpsFeed('hr-1', undefined, undefined, 'HR')).map((n) => n.event)).toEqual([
      NotificationEvent.LEAVE_SUBMITTED,
    ]);
    expect((await service.getOps(id, 'hr-1', undefined, 'HR'))?.id).toBe(id);
    expect(await service.markOpsRead(id, 'hr-1', undefined, 'HR')).toBeInstanceOf(Date);
  });

  it('shows stage two of a leave to those who hold hrAdmin, at the depot of the row, and to nobody else', async () => {
    const { service } = build();
    await service.notify(
      NotificationEvent.LEAVE_WAITING_HR,
      '+62811',
      { name: 'Sari', type: 'cuti tahunan', from: '6 Juli', to: '8 Juli', leaveId: 'lv-1' },
      null,
      'dep-1',
    );
    await drain();
    const kinds = async (id: string, depots: string[] | undefined, role: string) =>
      (await service.listOpsFeed(id, depots, undefined, role)).map((n) => n.event);
    expect(await kinds('hr-1', undefined, 'HR')).toEqual([NotificationEvent.LEAVE_WAITING_HR]);
    expect(await kinds('ho-1', undefined, 'HEAD_OFFICE')).toEqual([NotificationEvent.LEAVE_WAITING_HR]);
    // The manager signed stage one and does not hold hrAdmin; finance never did.
    expect(await kinds('mg-1', ['dep-1'], 'MANAGER')).toEqual([]);
    expect(await kinds('fi-1', undefined, 'FINANCE')).toEqual([]);
    // An account that has no depot yet reads only what is addressed to it.
    expect(
      (await service.listOpsFeed('hr-2', [], undefined, 'HR', { personalOnly: true })).map((n) => n.event),
    ).toEqual([]);
  });

  it('marks every row read, not only the page of fifty the list opens with', async () => {
    const { service } = build();
    for (let i = 0; i < 120; i += 1) {
      await service.notify(
        NotificationEvent.STOCK_LOW,
        '+62800',
        { depot: 'A', item: `Galon ${i}`, quantity: '1', minimum: '9' },
        null,
        'dep-1',
      );
    }
    await drain();
    expect(await service.markAllOpsRead('mg-1', ['dep-1'], undefined, 'MANAGER')).toBe(120);
    expect(await service.markAllOpsRead('mg-1', ['dep-1'], undefined, 'MANAGER')).toBe(0);
    // A caller that asks for more than the ceiling still gets the ceiling.
    expect(await service.markAllOpsRead('mg-2', ['dep-1'], 5_000_000, 'MANAGER')).toBe(120);
  });

  it('answers nothing, not everything, for an event filter that matches nothing', async () => {
    const { service } = build();
    await leave(service);
    await drain();
    expect(await service.listOpsFeed('hr-1', undefined, undefined, 'HR', { events: [] })).toEqual([]);
    expect(await service.listOpsFeed('hr-1', undefined, undefined, 'HR', { events: undefined })).toHaveLength(1);
  });

  it('never shows it to an account that has no depot yet, whatever its role', async () => {
    const { service } = build();
    await leave(service, {}, null);
    await drain();
    const nobody = await service.listOpsFeed('mg-2', [], undefined, 'MANAGER', { personalOnly: true });
    expect(nobody).toEqual([]);
  });

  it('opens one row for a reader who may see it, and says no to one who may not', async () => {
    const { service, repo } = build();
    await leave(service);
    await drain();
    const id = repo.records[0]!.id;
    expect((await service.getOps(id, 'hr-1', undefined, 'HR'))?.id).toBe(id);
    expect(await service.getOps(id, 'fi-1', undefined, 'FINANCE')).toBeNull();
    expect(await service.getOps(id, 'mg-9', ['dep-9'], 'MANAGER')).toBeNull();
  });

  it('lets only the reader a row was addressed to mark it read', async () => {
    const { service, repo } = build();
    await service.notify(NotificationEvent.ATTENDANCE_REJECTED, '+62811', { name: 'Sari', date: '19 Des' }, 'emp-sari');
    const id = repo.records[0]!.id;
    expect(await service.markOpsRead(id, 'emp-budi', undefined, 'STAFF_DEPOT')).toBeNull();
    expect(await service.markOpsRead(id, 'emp-sari', undefined, 'STAFF_DEPOT')).toBeInstanceOf(Date);
  });

  it('narrows a page by event, by cursor and to the unread', async () => {
    const { service, repo } = build();
    await leave(service);
    await service.notify(NotificationEvent.STOCK_LOW, '+62800', { depot: 'A', item: 'Galon', quantity: '1', minimum: '9' }, null, 'dep-1');
    await service.notify(NotificationEvent.STOCK_LOW, '+62800', { depot: 'A', item: 'Tutup', quantity: '1', minimum: '9' }, null, 'dep-1');
    await drain();
    const all = await service.listOpsFeed('mg-1', ['dep-1'], undefined, 'MANAGER');
    expect(all.map((n) => n.event)).toEqual([
      NotificationEvent.STOCK_LOW,
      NotificationEvent.STOCK_LOW,
      NotificationEvent.LEAVE_SUBMITTED,
    ]);
    const onlyLeave = await service.listOpsFeed('mg-1', ['dep-1'], undefined, 'MANAGER', {
      events: [NotificationEvent.LEAVE_SUBMITTED],
    });
    expect(onlyLeave).toHaveLength(1);
    const next = await service.listOpsFeed('mg-1', ['dep-1'], undefined, 'MANAGER', { after: all[0]!.id });
    expect(next.map((n) => n.id)).toEqual([all[1]!.id, all[2]!.id]);
    await service.markOpsRead(all[0]!.id, 'mg-1', ['dep-1'], 'MANAGER');
    const unread = await service.listOpsFeed('mg-1', ['dep-1'], undefined, 'MANAGER', { unreadOnly: true });
    expect(unread.map((n) => n.id)).toEqual([all[1]!.id, all[2]!.id]);
    expect(repo.records).toHaveLength(3);
  });
});

describe('the customer inbox detail', () => {
  it("returns a customer's own row and nobody else's", async () => {
    const { service, repo } = build();
    await service.notify(NotificationEvent.POINTS_EARNED, '+62811', { name: 'Sari', points: '40', orderNumber: 'HM-1' }, 'cust-1');
    const id = repo.records[0]!.id;
    expect((await service.getMine(id, 'cust-1'))?.id).toBe(id);
    expect(await service.getMine(id, 'cust-2')).toBeNull();
  });
});
