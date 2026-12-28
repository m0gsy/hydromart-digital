import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';

import { AuthenticatedUser } from '@hydromart/platform';

import { DraftSource } from '../../src/domain/draft-source';
import { HealthController } from '../../src/modules/health.controller';
import { PushController } from '../../src/modules/push.controller';
import { NotificationController } from '../../src/modules/notification.controller';
import { CampaignController } from '../../src/modules/campaign.controller';
import { NotificationEvent } from '../../src/domain/notification-event';
import { NotificationStatus } from '../../src/domain/notification-status';
import { CampaignStatus } from '../../src/domain/campaign-status';
import { CampaignChannel } from '../../src/domain/channel';
import { RecipientStatus } from '../../src/domain/recipient-status';
import { SubscribePushDto } from '../../src/modules/dto/push.dto';
import { CreateCampaignDto, CreateDepotCampaignDto } from '../../src/modules/dto/campaign.dto';
import { CampaignRecord } from '../../src/application/ports/campaign.repository';
import {
  NotificationRecord,
  OpsNotificationRecord,
} from '../../src/application/ports/notification.repository';

// Delegate-assert controllers: importing each controller also covers its DTO mapping. These
// call the real controller methods against mocked services, hitting every branch (guards,
// found/not-found, error paths) the e2e specs don't reach for these routes.

// An HQ role: the depot scope reads a missing role as the narrowest shape (never "sees everything").
const user: AuthenticatedUser = { sub: 'user-1', role: 'HEAD_OFFICE' } as AuthenticatedUser;

const notifRecord = (over: Partial<NotificationRecord> = {}): NotificationRecord => ({
  id: 'n1',
  event: NotificationEvent.ORDER_RECEIVED,
  customerId: 'cust-1',
  phone: '+6281',
  message: 'hi',
  status: NotificationStatus.SENT,
  error: null,
  destination: null,
  depotId: null,
  createdAt: new Date('2026-01-01'),
  ...over,
});

describe('HealthController', () => {
  it('reports ok when the database probe succeeds', async () => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
    const out = await new HealthController(prisma as never).check();
    expect(out.status).toBe('ok');
    expect(out.checks.database).toBe('up');
  });

  it('throws ServiceUnavailable when the database probe fails', async () => {
    const prisma = { $queryRaw: jest.fn().mockRejectedValue(new Error('down')) };
    await expect(new HealthController(prisma as never).check()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe('PushController', () => {
  it("sends a test push to the caller's own devices only and says how far it got", async () => {
    const push = { sendToCustomer: jest.fn().mockResolvedValue({ devices: 2, delivered: 1 }) };
    const controller = new PushController(push as never, {} as never);
    expect(await controller.test(user)).toEqual({ devices: 2, delivered: 1 });
    expect(push.sendToCustomer).toHaveBeenCalledTimes(1);
    expect(push.sendToCustomer.mock.calls[0]![0]).toBe('user-1');
  });

  it('returns the configured VAPID public key', () => {
    const controller = new PushController({} as never, { vapid: { publicKey: 'pub' } } as never);
    expect(controller.vapidPublicKey()).toEqual({ key: 'pub' });
  });

  it("subscribes the caller's device (maps dto keys)", async () => {
    const push = { subscribe: jest.fn().mockResolvedValue(undefined) };
    const controller = new PushController(push as never, {} as never);
    await controller.subscribe(user, {
      endpoint: 'https://push/1',
      keys: { p256dh: 'k', auth: 'a' },
    });
    expect(push.subscribe).toHaveBeenCalledWith('user-1', {
      endpoint: 'https://push/1',
      p256dh: 'k',
      auth: 'a',
    });
  });

  // F4: the key columns are NOT NULL and stay that way — no migration for the Android
  // transport — so an FCM row stores empty strings the FCM adapter never reads.
  it('stores an Android registration with empty keys rather than refusing it', async () => {
    const push = { subscribe: jest.fn().mockResolvedValue(undefined) };
    const controller = new PushController(push as never, {} as never);
    await controller.subscribe(user, { endpoint: 'fcm:DEVICE-TOKEN' });
    expect(push.subscribe).toHaveBeenCalledWith('user-1', {
      endpoint: 'fcm:DEVICE-TOKEN',
      p256dh: '',
      auth: '',
    });
  });

  // The endpoint comes from the query string, so the owner must come from the token:
  // deleting on the endpoint alone let any signed-in account unregister another
  // person's device.
  it('unsubscribes a device by endpoint, scoped to the caller', async () => {
    const push = { unsubscribe: jest.fn().mockResolvedValue(undefined) };
    const controller = new PushController(push as never, {} as never);
    await controller.unsubscribe({ sub: 'cust-1' } as never, 'https://push/1');
    expect(push.unsubscribe).toHaveBeenCalledWith('cust-1', 'https://push/1');
  });

  it('rejects an empty endpoint on unsubscribe', async () => {
    const controller = new PushController({} as never, {} as never);
    await expect(
      controller.unsubscribe({ sub: 'cust-1' } as never, ''),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('NotificationController', () => {
  /*
   * UU PDP item 13. auth-service's erasure registry calls this; before it existed, deletion
   * was one call to customer-service and `docs/AUDIT_L3.md` §4.2 counted 3.050 crm rows
   * left carrying the phone numbers of people who had asked to be forgotten.
   */
  it('forwards a PDP erasure with the phone the registry sent', async () => {
    const notifications = { erasePerson: jest.fn().mockResolvedValue({ erased: 3050 }) };
    const ctrl = new NotificationController(notifications as never);

    expect(await ctrl.pdpAnonymise({ customerId: 'c1', phone: '+628111' } as never)).toEqual({
      erased: 3050,
    });
    expect(notifications.erasePerson).toHaveBeenCalledWith('c1', '+628111');

    await ctrl.pdpAnonymise({ customerId: 'c1' } as never);
    expect(notifications.erasePerson).toHaveBeenLastCalledWith('c1', null);
  });

  it("lists the current customer's inbox", async () => {
    const notifications = { listForCustomer: jest.fn().mockResolvedValue([notifRecord()]) };
    const out = await new NotificationController(notifications as never).listMine(user);
    expect(notifications.listForCustomer).toHaveBeenCalledWith('user-1');
    expect(out[0].id).toBe('n1');
  });

  it('lists the ops feed with read receipts', async () => {
    const ops: OpsNotificationRecord = {
      ...notifRecord({ event: NotificationEvent.STOCK_LOW }),
      readAt: null,
    };
    const notifications = { listOpsFeed: jest.fn().mockResolvedValue([ops]) };
    const out = await new NotificationController(notifications as never).listOps(user, {});
    // O6: the caller's depot scope rides along. This `user` is an HQ role with no depot of
    // its own, so the scope is `undefined` — "every depot", which is what it saw before.
    // Flow 6b: and the reader's role, which decides the decision rows they see.
    expect(notifications.listOpsFeed).toHaveBeenCalledWith('user-1', undefined, undefined, user.role, {
      events: undefined,
      after: undefined,
      unreadOnly: undefined,
      personalOnly: false,
    });
    expect(out[0].readAt).toBeNull();
  });

  it('scopes the ops feed to a depot-locked caller own depot (O6)', async () => {
    const ops: OpsNotificationRecord = {
      ...notifRecord({ event: NotificationEvent.STOCK_LOW }),
      readAt: null,
    };
    const notifications = { listOpsFeed: jest.fn().mockResolvedValue([ops]) };
    const staff = { sub: 'staff-1', role: 'STAFF_DEPOT', depotId: 'depot-a' } as never;
    await new NotificationController(notifications as never).listOps(staff, {});
    expect(notifications.listOpsFeed).toHaveBeenCalledWith('staff-1', ['depot-a'], undefined, 'STAFF_DEPOT', {
      events: undefined,
      after: undefined,
      unreadOnly: undefined,
      personalOnly: false,
    });
  });

  it('reads only what is addressed to a depot-bound account that has no depot yet', async () => {
    const notifications = { listOpsFeed: jest.fn().mockResolvedValue([]) };
    const nobody = { sub: 'staff-2', role: 'KEPALA_DEPOT', depotId: null } as never;
    await new NotificationController(notifications as never).listOps(nobody, {});
    expect(notifications.listOpsFeed).toHaveBeenCalledWith('staff-2', [], undefined, 'KEPALA_DEPOT', {
      events: undefined,
      after: undefined,
      unreadOnly: undefined,
      personalOnly: true,
    });
  });

  it('passes the feed filters through and drops event names this service does not file', async () => {
    const notifications = { listOpsFeed: jest.fn().mockResolvedValue([]) };
    const ctrl = new NotificationController(notifications as never);
    await ctrl.listOps(user, {
      events: 'STOCK_LOW, NOT_AN_EVENT ,LEAVE_SUBMITTED',
      cursor: '2c4e6a3e-0000-4000-8000-000000000001',
      unread: true,
      limit: 20,
    } as never);
    expect(notifications.listOpsFeed).toHaveBeenCalledWith('user-1', undefined, 20, user.role, {
      events: ['STOCK_LOW', 'LEAVE_SUBMITTED'],
      after: '2c4e6a3e-0000-4000-8000-000000000001',
      unreadOnly: true,
      personalOnly: false,
    });
    // Only unknown names means a filter that matches nothing, not the whole feed.
    await ctrl.listOps(user, { events: 'NOPE' } as never);
    expect(notifications.listOpsFeed).toHaveBeenLastCalledWith('user-1', undefined, undefined, user.role, {
      events: [],
      after: undefined,
      unreadOnly: undefined,
      personalOnly: false,
    });
  });

  it('shows delivery counts to head office only, and hides the stored phone of a row addressed to someone else', async () => {
    const row: OpsNotificationRecord = {
      ...notifRecord({ event: NotificationEvent.LEAVE_SUBMITTED, customerId: null, phone: '+628111' }),
      readAt: null,
      devices: 3,
      delivered: 2,
    };
    const notifications = { listOpsFeed: jest.fn().mockResolvedValue([row]) };
    const ctrl = new NotificationController(notifications as never);
    const hq = await ctrl.listOps({ sub: 'u1', role: 'DIREKTUR' } as never, {});
    expect(hq[0].delivery).toEqual({ devices: 3, delivered: 2 });
    expect(hq[0].phone).toBe('');
    const manager = await ctrl.listOps({ sub: 'u2', role: 'MANAGER', depotIds: ['d1'] } as never, {});
    expect(manager[0].delivery).toBeNull();
  });

  it('opens one row of the feed, or says it is not theirs', async () => {
    const row: OpsNotificationRecord = { ...notifRecord({ event: NotificationEvent.STOCK_LOW }), readAt: null };
    const notifications = { getOps: jest.fn().mockResolvedValueOnce(row).mockResolvedValueOnce(null) };
    const ctrl = new NotificationController(notifications as never);
    expect((await ctrl.getOps('n1', user)).id).toBe('n1');
    expect(notifications.getOps).toHaveBeenCalledWith('n1', 'user-1', undefined, user.role, false);
    await expect(ctrl.getOps('n2', user)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("opens one row of the customer's own inbox, or says it is not theirs", async () => {
    const notifications = { getMine: jest.fn().mockResolvedValueOnce(notifRecord()).mockResolvedValueOnce(null) };
    const ctrl = new NotificationController(notifications as never);
    expect((await ctrl.getMine('n1', user)).id).toBe('n1');
    expect(notifications.getMine).toHaveBeenCalledWith('n1', 'user-1');
    await expect(ctrl.getMine('n2', user)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('marks one ops notification read', async () => {
    const readAt = new Date('2026-02-02');
    const notifications = { markOpsRead: jest.fn().mockResolvedValue(readAt) };
    const out = await new NotificationController(notifications as never).markOpsRead('n1', user);
    expect(out).toEqual({ readAt });
  });

  it('throws NotFound when the ops notification does not exist', async () => {
    const notifications = { markOpsRead: jest.fn().mockResolvedValue(null) };
    await expect(
      new NotificationController(notifications as never).markOpsRead('n1', user),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('marks the whole ops feed read', async () => {
    const notifications = { markAllOpsRead: jest.fn().mockResolvedValue(3) };
    expect(await new NotificationController(notifications as never).markAllOpsRead(user)).toEqual({
      marked: 3,
    });
  });

  it('dispatches a token-triggered notification (send)', async () => {
    const notifications = { notify: jest.fn().mockResolvedValue(notifRecord()) };
    const controller = new NotificationController(notifications as never);
    const out = await controller.send({
      event: NotificationEvent.ORDER_RECEIVED,
      phone: '+6281',
      vars: { name: 'Andi' },
      customerId: 'cust-1',
    });
    expect(notifications.notify).toHaveBeenCalledWith(
      NotificationEvent.ORDER_RECEIVED,
      '+6281',
      { name: 'Andi' },
      'cust-1',
      // F8: the depot an OPS alert is about, so crm can push it to that depot's own staff.
      // Null on a customer event, which already has an account to reach.
      null,
      null,
    );
    expect(out?.id).toBe('n1');
  });

  it('dispatches internally, defaulting absent vars/customerId', async () => {
    const notifications = { notify: jest.fn().mockResolvedValue(notifRecord()) };
    const controller = new NotificationController(notifications as never);
    await controller.sendInternal({ event: NotificationEvent.STOCK_LOW, phone: '+6281' });
    expect(notifications.notify).toHaveBeenCalledWith(
      NotificationEvent.STOCK_LOW,
      '+6281',
      {},
      null,
      null,
      null,
    );
  });

  /*
   * F8. The one ops alert that carries a depot. Without it, `notify` skips push entirely
   * (no customer id) and a HIGH-severity incident reaches the feed and no device at all.
   */
  it('passes the depot an ops alert is about through to the service', async () => {
    const notifications = { notify: jest.fn().mockResolvedValue(notifRecord()) };
    const controller = new NotificationController(notifications as never);
    await controller.sendInternal({
      event: NotificationEvent.COURIER_INCIDENT,
      phone: '+6281',
      depotId: 'dep-1',
    });
    expect(notifications.notify).toHaveBeenCalledWith(
      NotificationEvent.COURIER_INCIDENT,
      '+6281',
      {},
      null,
      'dep-1',
      null,
    );
  });

  it('passes the sender-derived dedupe key through to the service', async () => {
    const notifications = { notify: jest.fn().mockResolvedValue(notifRecord()) };
    const controller = new NotificationController(notifications as never);
    await controller.sendInternal({
      event: NotificationEvent.STOCK_LOW,
      phone: '+6281',
      dedupeKey: 'k-1',
    });
    expect(notifications.notify).toHaveBeenCalledWith(
      NotificationEvent.STOCK_LOW,
      '+6281',
      {},
      null,
      null,
      'k-1',
    );
  });
});

describe('CampaignController', () => {
  const record = (over: Partial<CampaignRecord> = {}): CampaignRecord => ({
    id: 'camp-1',
    name: 'Blast',
    channel: CampaignChannel.WHATSAPP,
    messageTemplate: 'Hi {{name}}',
    status: CampaignStatus.DRAFT,
    totalRecipients: 1,
    sentCount: 0,
    failedCount: 0,
    createdBy: 'staff-1',
    scheduledFor: null,
    source: DraftSource.STAFF,
    aiSuggestionId: null,
    aiReason: null,
    aiRequestHash: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    sentAt: null,
    recipients: [
      {
        id: 'r1',
        campaignId: 'camp-1',
        customerId: null,
        phone: '+6281',
        name: 'Andi',
        status: RecipientStatus.PENDING,
        error: null,
        sentAt: null,
        createdAt: new Date('2026-01-01'),
      },
    ],
    ...over,
  });

  /*
   * OPS-04 — the depot's own send. The depot broadcast screen drafted a campaign here and
   * never sent it, because sending lived behind `campaignWrite` (head office). This route is
   * the same send, bounded to the campaign the caller created.
   */
  it('sends the campaign the caller created, and passes who is asking', async () => {
    const campaigns = { sendOwn: jest.fn().mockResolvedValue(record({ status: CampaignStatus.SENDING })) };
    const controller = new CampaignController(campaigns as never);
    const out = await controller.sendOwn('camp-1', user);
    expect(campaigns.sendOwn).toHaveBeenCalledWith('camp-1', 'user-1');
    expect(out.status).toBe(CampaignStatus.SENDING);
  });

  // CRM-05: the depot half of reading a campaign - own campaigns only, numbers masked.
  it('lists and opens the caller own campaigns, masking recipient numbers for a role without the directory', async () => {
    const withRecipients = record({
      recipients: [{ id: 'r1', campaignId: 'camp-1', customerId: 'c1', phone: '+628123456789', name: 'Budi', status: 'SENT', error: null, sentAt: null, createdAt: new Date() }] as never,
    });
    const campaigns = {
      listMine: jest.fn().mockResolvedValue({ items: [record()], total: 1, page: 1, limit: 20 }),
      getOwn: jest.fn().mockResolvedValue(withRecipients),
    };
    const controller = new CampaignController(campaigns as never);
    const mgr = { sub: 'user-1', role: 'KEPALA_DEPOT' } as never;
    await controller.listMine({ page: 1, limit: 20 } as never, mgr);
    expect(campaigns.listMine).toHaveBeenCalledWith('user-1', 1, 20);
    const masked = await controller.getMine('camp-1', mgr);
    expect(campaigns.getOwn).toHaveBeenCalledWith('camp-1', 'user-1');
    expect(masked.recipients[0]!.phone).toBe('•••789');
    expect(masked.recipients[0]!.name).toBeNull();
    // A role that may read the directory sees the real number.
    const full = await controller.getMine('camp-1', { sub: 'user-1', role: 'SUPER_ADMIN' } as never);
    expect(full.recipients[0]!.phone).toBe('+628123456789');
  });

  it('cancels a campaign (CRM-04)', async () => {
    const campaigns = {
      cancel: jest.fn().mockResolvedValue(record({ status: CampaignStatus.CANCELLED })),
    };
    const controller = new CampaignController(campaigns as never);
    expect((await controller.cancel('camp-1')).status).toBe(CampaignStatus.CANCELLED);
    expect(campaigns.cancel).toHaveBeenCalledWith('camp-1');
  });

  it('creates a campaign, forwarding the caller token', async () => {
    const campaigns = { create: jest.fn().mockResolvedValue(record()) };
    const controller = new CampaignController(campaigns as never);
    const out = await controller.create(
      user,
      {
        name: 'Blast',
        messageTemplate: 'Hi {{name}}',
        segment: { city: 'Depok' },
      } as CreateCampaignDto,
      'Bearer tok',
    );
    expect(campaigns.create).toHaveBeenCalledWith(
      'user-1',
      'Blast',
      'Hi {{name}}',
      undefined,
      { city: 'Depok' },
      'Bearer tok',
      null,
    );
    expect(out.recipients).toHaveLength(1);
  });

  // The depot route takes NO authorization argument — that is the point of it. The
  // directory is opened as a service, and the depot comes from the top-level field the
  // DepotScopeGuard has already checked.
  it('creates a depot campaign without forwarding any caller token', async () => {
    const campaigns = { createForDepot: jest.fn().mockResolvedValue(record()) };
    const controller = new CampaignController(campaigns as never);
    const out = await controller.createForDepot(user, {
      depotId: 'depot-mine',
      name: 'Promo',
      messageTemplate: 'Hi',
      segment: { lapsedDays: 60 },
    } as CreateDepotCampaignDto);
    expect(campaigns.createForDepot).toHaveBeenCalledWith(
      'user-1',
      'depot-mine',
      'Promo',
      'Hi',
      { lapsedDays: 60 },
      null,
    );
    expect(out.recipients).toHaveLength(1);
  });

  it('lists campaigns (paginated)', async () => {
    const campaigns = {
      list: jest
        .fn()
        .mockResolvedValue({ items: [record()], total: 1, page: 1, limit: 20, totalPages: 1 }),
    };
    const controller = new CampaignController(campaigns as never);
    const out = await controller.list({ page: 1, limit: 20 });
    expect(campaigns.list).toHaveBeenCalledWith(1, 20);
    expect(out.total).toBe(1);
  });

  it('gets one campaign', async () => {
    const campaigns = { get: jest.fn().mockResolvedValue(record()) };
    const out = await new CampaignController(campaigns as never).get('camp-1', {
      role: 'MARKETING',
    } as never);
    expect(out.id).toBe('camp-1');
    expect(out.recipients[0].name).toBe(record().recipients[0].name);
  });

  // CRM-4: a reader without the customer directory gets statuses, not people.
  it('strips recipient names and numbers for a reader without the customer directory', async () => {
    const campaigns = { get: jest.fn().mockResolvedValue(record()) };
    const out = await new CampaignController(campaigns as never).get('camp-1', {
      role: 'DIREKTUR',
    } as never);
    expect(out.recipients[0].name).toBeNull();
    expect(out.recipients[0].phone).toMatch(/^•••\d{3}$/);
    expect(out.recipients[0].status).toBe(record().recipients[0].status);
  });

  it('sends a campaign', async () => {
    const campaigns = {
      send: jest.fn().mockResolvedValue(record({ status: CampaignStatus.SENT, sentCount: 1 })),
    };
    const out = await new CampaignController(campaigns as never).send('camp-1', { sub: 'staff' } as never);
    expect(campaigns.send).toHaveBeenCalledWith('camp-1', 'staff');
    expect(out.status).toBe(CampaignStatus.SENT);
  });
});

describe('request DTO transforms', () => {
  it('nests the push keys object (SubscribePushDto @Type arrow)', () => {
    const dto = plainToInstance(SubscribePushDto, {
      endpoint: 'https://push/1',
      keys: { p256dh: 'k', auth: 'a' },
    });
    expect(dto.keys).toBeInstanceOf(Object);
    expect(dto.keys?.p256dh).toBe('k');
  });

  // F4: an Android registration has no keypair — Google encrypts the transport itself —
  // so `keys` is optional and the controller has to survive its absence.
  it('accepts an FCM registration with no keys at all', () => {
    const dto = plainToInstance(SubscribePushDto, { endpoint: 'fcm:DEVICE-TOKEN' });
    expect(dto.keys).toBeUndefined();
    expect(dto.endpoint).toBe('fcm:DEVICE-TOKEN');
  });

  it('nests recipient + segment and coerces page numbers (campaign @Type arrows)', () => {
    const dto = plainToInstance(CreateCampaignDto, {
      name: 'Blast',
      messageTemplate: 'Hi',
      recipients: [{ phone: '+6281', name: 'Andi' }],
      segment: { tier: 'GOLD', city: 'Jakarta' },
    });
    expect(dto.recipients?.[0].phone).toBe('+6281');
    expect(dto.segment?.tier).toBe('GOLD');
  });
});
