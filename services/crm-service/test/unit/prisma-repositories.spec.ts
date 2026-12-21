import { DraftSource } from '../../src/domain/draft-source';
import { CampaignChannel } from '../../src/domain/channel';
import { CampaignStatus } from '../../src/domain/campaign-status';
import { RecipientStatus } from '../../src/domain/recipient-status';
import { BroadcastLevel } from '../../src/domain/broadcast-level';
import { NotificationStatus } from '../../src/domain/notification-status';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { CampaignPrismaRepository } from '../../src/infrastructure/prisma/campaign.prisma.repository';
import { NotificationPrismaRepository } from '../../src/infrastructure/prisma/notification.prisma.repository';
import { BroadcastPrismaRepository } from '../../src/infrastructure/prisma/broadcast.prisma.repository';
import { PushSubscriptionPrismaRepository } from '../../src/infrastructure/prisma/push.prisma.repository';
import { PERSONAL_OPS_EVENTS } from '../../src/domain/notification-event';

/**
 * The row-level clause every ops feed read carries: what is addressed to the reader, or filed for whoever may
 * decide it: only for an event the reader may decide, and at their depots when they are tied to some.
 */
const PERSONAL_CLAUSE = (staffId: string, decidable: string[] = [], depotIds?: string[]) => ({
  OR: [
    { event: { notIn: PERSONAL_OPS_EVENTS } },
    { customerId: staffId },
    ...(decidable.length > 0
      ? [{ customerId: null, event: { in: decidable }, ...(depotIds ? { depotId: { in: depotIds } } : {}) }]
      : []),
  ],
});
const DEPOT_CLAUSE = (depotIds: string[]) => ({ OR: [{ depotId: { in: depotIds } }, { depotId: null }] });

const recipientRow = () => ({
  id: 'rcpt-1',
  campaignId: 'camp-1',
  customerId: 'cust-1',
  phone: '+6281234567890',
  name: 'Budi',
  status: 'PENDING',
  error: null,
  sentAt: null,
  createdAt: new Date('2026-01-01'),
});

const campaignRow = () => ({
  id: 'camp-1',
  name: 'Promo Ramadan',
  channel: 'WHATSAPP',
  messageTemplate: 'Hi {{name}}',
  status: 'DRAFT',
  totalRecipients: 1,
  sentCount: 0,
  failedCount: 0,
  createdBy: 'staff-1',
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
  sentAt: null,
  scheduledFor: null,
  source: 'STAFF',
  aiSuggestionId: null,
  aiReason: null,
});

describe('CampaignPrismaRepository', () => {
  const campaign = {
    create: jest.fn(),
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  };
  const campaignRecipient = {
    findMany: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    groupBy: jest.fn(),
  };
  const prisma = {
    campaign,
    campaignRecipient,
    $transaction: jest.fn(),
  } as unknown as PrismaService;
  const repo = new CampaignPrismaRepository(prisma);

  beforeEach(() => jest.clearAllMocks());

  it('creates a campaign atomically and maps enums + recipients', async () => {
    const created = { ...campaignRow(), recipients: [recipientRow()] };
    campaign.create.mockResolvedValue(created);
    (prisma.$transaction as jest.Mock).mockImplementation((cb) => cb(prisma));

    const record = await repo.create({
      createdBy: 'staff-1',
      name: 'Promo Ramadan',
      messageTemplate: 'Hi {{name}}',
      recipients: [{ customerId: 'cust-1', phone: '+6281234567890', name: 'Budi' }, { phone: '+62800' }],
    });

    expect(campaign.create).toHaveBeenCalledWith({
      data: {
        name: 'Promo Ramadan',
        messageTemplate: 'Hi {{name}}',
        createdBy: 'staff-1',
        totalRecipients: 2,
        scheduledFor: null,
        aiSuggestionId: null,
        aiReason: null,
        aiRequestHash: null,
        depotId: null,
        waTemplate: null,
        offerVoucherId: null,
        recipients: {
          create: [
            { customerId: 'cust-1', phone: '+6281234567890', name: 'Budi' },
            { customerId: null, phone: '+62800', name: null },
          ],
        },
      },
      include: { recipients: { orderBy: { createdAt: 'asc' } } },
    });
    expect(record.channel).toBe(CampaignChannel.WHATSAPP);
    expect(record.status).toBe(CampaignStatus.DRAFT);
    expect(record.recipients[0].status).toBe(RecipientStatus.PENDING);
  });

  it('findById maps the row when present', async () => {
    campaign.findUnique.mockResolvedValue({ ...campaignRow(), recipients: [recipientRow()] });
    const record = await repo.findById('camp-1');
    expect(campaign.findUnique).toHaveBeenCalledWith({
      where: { id: 'camp-1' },
      include: { recipients: { orderBy: { createdAt: 'asc' } } },
    });
    expect(record?.id).toBe('camp-1');
    expect(record?.recipients).toHaveLength(1);
  });

  it('stores the AI marker on create and finds a draft by its suggestion id (HD-17)', async () => {
    const row = { ...campaignRow(), source: 'AI', aiSuggestionId: 's-1', aiReason: 'sepi', recipients: [] };
    campaign.create.mockResolvedValue(row);
    await repo.create({
      createdBy: 'p-1',
      name: 'n',
      messageTemplate: 'm',
      recipients: [{ phone: '+62800' }],
      source: DraftSource.AI,
      aiSuggestionId: 's-1',
      aiReason: 'sepi',
    });
    expect(campaign.create.mock.calls.at(-1)![0].data).toMatchObject({
      source: 'AI',
      aiSuggestionId: 's-1',
      aiReason: 'sepi',
    });
    campaign.findUnique.mockResolvedValue(row);
    const found = await repo.findByAiSuggestionId('s-1');
    expect(campaign.findUnique).toHaveBeenLastCalledWith({
      where: { aiSuggestionId: 's-1' },
      include: { recipients: { orderBy: { createdAt: 'asc' } } },
    });
    expect(found).toMatchObject({ source: 'AI', aiSuggestionId: 's-1', aiReason: 'sepi' });
    campaign.findUnique.mockResolvedValue(null);
    expect(await repo.findByAiSuggestionId('none')).toBeNull();
  });

  it('findById returns null when absent', async () => {
    campaign.findUnique.mockResolvedValue(null);
    expect(await repo.findById('missing')).toBeNull();
  });

  it('findByIdRecipients maps recipient rows', async () => {
    campaignRecipient.findMany.mockResolvedValue([recipientRow()]);
    const rows = await repo.findByIdRecipients('camp-1');
    expect(campaignRecipient.findMany).toHaveBeenCalledWith({
      where: { campaignId: 'camp-1' },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows[0].status).toBe(RecipientStatus.PENDING);
  });

  it('list paginates via $transaction and omits recipients', async () => {
    (prisma.$transaction as jest.Mock).mockResolvedValue([[campaignRow()], 5]);
    const result = await repo.list(2, 10);
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(campaign.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: { createdAt: 'desc' },
      skip: 10,
      take: 10,
    });
    expect(campaign.count).toHaveBeenCalledWith({ where: {} });
    expect(result.total).toBe(5);
    expect(result.items[0].recipients).toEqual([]);
  });

  // CRM-05: a depot manager's list is filtered to their own campaigns, and so is the count.
  it('list narrows to the creator when asked', async () => {
    (prisma.$transaction as jest.Mock).mockResolvedValue([[campaignRow()], 1]);
    await repo.list(1, 20, 'mgr-1');
    expect(campaign.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { createdBy: 'mgr-1' } }));
    expect(campaign.count).toHaveBeenCalledWith({ where: { createdBy: 'mgr-1' } });
  });

  // B-17: the DRAFT predicate must be in the WHERE. `update({ where: { id } })` let two
  // simultaneous sends both claim and both broadcast, over WhatsApp, unsendably.
  it('markSending claims only a DRAFT campaign and reports whether it won', async () => {
    campaign.updateMany.mockResolvedValue({ count: 1 });
    expect(await repo.markSending('camp-1')).toBe(true);
    expect(campaign.updateMany).toHaveBeenCalledWith({
      where: { id: 'camp-1', status: 'DRAFT' },
      data: { status: 'SENDING' },
    });
  });

  it('markSending reports false when somebody else already claimed it', async () => {
    campaign.updateMany.mockResolvedValue({ count: 0 });
    expect(await repo.markSending('camp-1')).toBe(false);
  });

  it('findSending returns oldest-first, due only, and never loads recipients wholesale', async () => {
    campaign.findMany.mockResolvedValue([campaignRow()]);
    const now = new Date('2026-08-13T12:00:00.000Z');
    const out = await repo.findSending(5, now);
    // A scheduled campaign is SENDING from the moment staff press the button; the due
    // predicate is the only thing keeping tomorrow's blast out of today's sweep.
    expect(campaign.findMany).toHaveBeenCalledWith({
      where: {
        status: 'SENDING',
        AND: [{ OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }] }],
      },
      orderBy: { createdAt: 'asc' },
      take: 5,
    });
    expect(out[0].recipients).toEqual([]);
  });

  it('findSending leaves out held depots IN THE QUERY and keeps network-wide campaigns (NULL depot)', async () => {
    campaign.findMany.mockResolvedValue([]);
    const now = new Date('2026-08-13T12:00:00.000Z');
    await repo.findSending(5, now, ['d-held']);
    expect(campaign.findMany).toHaveBeenLastCalledWith({
      where: {
        status: 'SENDING',
        AND: [
          { OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }] },
          { OR: [{ depotId: null }, { depotId: { notIn: ['d-held'] } }] },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 5,
    });
  });

  it('claimRecipients moves PENDING rows then reads back only what it moved', async () => {
    campaignRecipient.findMany
      .mockResolvedValueOnce([{ id: 'r-1' }, { id: 'r-2' }])
      .mockResolvedValueOnce([recipientRow()]);
    campaignRecipient.updateMany.mockResolvedValue({ count: 1 });

    const now = new Date('2026-09-17T10:00:00.000Z');
    const claimed = await repo.claimRecipients('camp-1', 200, now);
    // CRM-9: pending rows, plus SENDING rows whose claim is stale or predates the column.
    const claimable = [
      { status: 'PENDING' },
      { status: 'SENDING', claimedAt: null },
      { status: 'SENDING', claimedAt: { lt: new Date('2026-09-17T09:50:00.000Z') } },
    ];
    expect(campaignRecipient.findMany).toHaveBeenNthCalledWith(1, {
      where: { campaignId: 'camp-1', OR: claimable },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: { id: true },
    });
    expect(campaignRecipient.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['r-1', 'r-2'] }, OR: claimable },
      data: { status: 'SENDING', claimToken: expect.any(String), claimedAt: now },
    });
    // Read back on THIS claim's token: an overlapping sweep's SENDING rows are not ours.
    const token = campaignRecipient.updateMany.mock.calls[0][0].data.claimToken;
    expect(campaignRecipient.findMany).toHaveBeenLastCalledWith({
      where: { id: { in: ['r-1', 'r-2'] }, claimToken: token },
      orderBy: { createdAt: 'asc' },
    });
    expect(claimed).toHaveLength(1);
  });

  it('claimRecipients short-circuits when nothing is pending', async () => {
    campaignRecipient.findMany.mockResolvedValueOnce([]);
    expect(await repo.claimRecipients('camp-1', 200)).toEqual([]);
    expect(campaignRecipient.updateMany).not.toHaveBeenCalled();
  });

  // A claimed-but-unfinished recipient is outstanding work. Counting SENDING as done
  // would let a sweep that died mid-batch finalise the campaign and strand those rows.
  it('tally counts SENDING as still pending', async () => {
    campaignRecipient.groupBy.mockResolvedValue([
      { status: 'PENDING', _count: { _all: 3 } },
      { status: 'SENDING', _count: { _all: 2 } },
      { status: 'SENT', _count: { _all: 7 } },
    ]);
    expect(await repo.tally('camp-1')).toEqual({ pending: 5, sent: 7, failed: 0, skipped: 0 });
  });

  it('recordRecipientResult persists a recipient outcome', async () => {
    campaignRecipient.update.mockResolvedValue(recipientRow());
    const sentAt = new Date('2026-02-02');
    await repo.recordRecipientResult('rcpt-1', RecipientStatus.SENT, null, sentAt);
    expect(campaignRecipient.update).toHaveBeenCalledWith({
      where: { id: 'rcpt-1' },
      data: { status: 'SENT', error: null, sentAt },
    });
  });

  it('finalize closes only a campaign still SENDING, with the final counts', async () => {
    const sentAt = new Date('2026-02-03');
    campaign.updateMany.mockResolvedValue({ count: 1 });
    campaign.findUniqueOrThrow.mockResolvedValue({ ...campaignRow(), status: 'SENT', recipients: [] });
    const record = await repo.finalize('camp-1', 3, 0, sentAt);
    expect(campaign.updateMany).toHaveBeenCalledWith({
      where: { id: 'camp-1', status: 'SENDING' },
      data: { status: 'SENT', sentCount: 3, failedCount: 0, sentAt },
    });
    expect(record.status).toBe(CampaignStatus.SENT);
  });

  it('finalize can close as COMPLETED_WITH_FAILURES', async () => {
    campaign.updateMany.mockResolvedValue({ count: 1 });
    campaign.findUniqueOrThrow.mockResolvedValue({ ...campaignRow(), recipients: [] });
    await repo.finalize('camp-1', 3, 1, new Date(), CampaignStatus.COMPLETED_WITH_FAILURES);
    expect(campaign.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED_WITH_FAILURES' }) }),
    );
  });

  it('cancel stops a DRAFT or SENDING campaign, skips its pending recipients and stores the counts', async () => {
    campaign.updateMany.mockResolvedValue({ count: 1 });
    campaignRecipient.updateMany.mockResolvedValue({ count: 4 });
    campaignRecipient.groupBy.mockResolvedValue([
      { status: 'SENT', _count: { _all: 6 } },
      { status: 'FAILED', _count: { _all: 1 } },
    ]);
    campaign.update.mockResolvedValue(campaignRow());
    expect(await repo.cancel('camp-1')).toBe(true);
    expect(campaign.updateMany).toHaveBeenCalledWith({
      where: { id: 'camp-1', status: { in: ['DRAFT', 'SENDING'] } },
      data: { status: 'CANCELLED' },
    });
    expect(campaignRecipient.updateMany).toHaveBeenCalledWith({
      where: { campaignId: 'camp-1', status: 'PENDING' },
      data: { status: 'SKIPPED', error: 'kampanye dibatalkan' },
    });
    expect(campaign.update).toHaveBeenCalledWith({
      where: { id: 'camp-1' },
      data: { sentCount: 6, failedCount: 1 },
    });
  });

  it('cancel on a finished campaign changes nothing', async () => {
    campaign.updateMany.mockResolvedValue({ count: 0 });
    campaignRecipient.updateMany.mockClear();
    expect(await repo.cancel('camp-1')).toBe(false);
    expect(campaignRecipient.updateMany).not.toHaveBeenCalled();
  });
});

describe('NotificationPrismaRepository', () => {
  const notification = {
    create: jest.fn(),
    findMany: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
  };
  const opsNotificationRead = {
    upsert: jest.fn(),
    createMany: jest.fn(),
  };
  const prisma = { notification, opsNotificationRead } as unknown as PrismaService;
  const repo = new NotificationPrismaRepository(prisma);
  const notifRow = () => ({
    id: 'notif-1',
    event: 'order.confirmed',
    customerId: 'cust-1',
    phone: '+6281234567890',
    message: 'Order confirmed',
    status: 'SENT',
    error: null,
    destination: '/orders',
    depotId: null,
    createdAt: new Date('2026-01-01'),
  });

  beforeEach(() => jest.clearAllMocks());

  it('record appends and maps the status enum', async () => {
    notification.create.mockResolvedValue(notifRow());
    const record = await repo.record({
      event: 'order.confirmed',
      customerId: 'cust-1',
      phone: '+6281234567890',
      message: 'Order confirmed',
      status: NotificationStatus.SENT,
      error: null,
      destination: '/orders',
      depotId: null,
    });
    expect(notification.create).toHaveBeenCalledWith({
      data: {
        event: 'order.confirmed',
        customerId: 'cust-1',
        phone: '+6281234567890',
        message: 'Order confirmed',
        status: 'SENT',
        error: null,
        destination: '/orders',
        depotId: null,
      },
    });
    expect(record.status).toBe(NotificationStatus.SENT);
  });

  it('listForCustomer returns the newest-first feed', async () => {
    notification.findMany.mockResolvedValue([notifRow()]);
    const rows = await repo.listForCustomer('cust-1', 20);
    expect(notification.findMany).toHaveBeenCalledWith({
      where: { customerId: 'cust-1' },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    expect(rows[0].status).toBe(NotificationStatus.SENT);
  });

  it('listForCustomer maps empty result', async () => {
    notification.findMany.mockResolvedValue([]);
    expect(await repo.listForCustomer('cust-1', 20)).toEqual([]);
  });

  it('listOpsFeedFor filters by the events set and joins only the caller read receipt', async () => {
    const readAt = new Date('2026-01-02');
    notification.findMany.mockResolvedValue([
      { ...notifRow(), status: 'FAILED', opsReads: [{ readAt }] },
      { ...notifRow(), id: 'notif-2', opsReads: [] },
    ]);
    const rows = await repo.listOpsFeedFor(['stock.low', 'courier.incident'], 'staff-1', 5);
    expect(notification.findMany).toHaveBeenCalledWith({
      where: {
        event: { in: ['stock.low', 'courier.incident'] },
        // CRM-3: a personal HR row is visible to its recipient only.
        AND: [PERSONAL_CLAUSE('staff-1')],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 5,
      include: { opsReads: { where: { staffId: 'staff-1' }, select: { readAt: true } } },
    });
    expect(rows[0].status).toBe(NotificationStatus.FAILED);
    expect(rows[0].readAt).toEqual(readAt);
    expect(rows[1].readAt).toBeNull();
    expect(rows[0]).not.toHaveProperty('opsReads');

    // O6 + CRM-3: a depot-scoped reader gets both filters.
    notification.findMany.mockResolvedValue([]);
    await repo.listOpsFeedFor(['stock.low'], 'staff-1', 5, ['d1']);
    expect(notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          event: { in: ['stock.low'] },
          AND: [{ OR: [{ depotId: { in: ['d1'] } }, { depotId: null }] }, PERSONAL_CLAUSE('staff-1')],
        },
      }),
    );
  });

  it('listOpsFeedFor pages after a cursor row and can keep only the unread', async () => {
    const at = new Date('2026-01-05T00:00:00Z');
    notification.findUnique.mockResolvedValueOnce({ id: 'notif-9', createdAt: at });
    notification.findMany.mockResolvedValue([]);
    await repo.listOpsFeedFor(['stock.low'], 'staff-1', 5, undefined, { after: 'notif-9', unreadOnly: true });
    expect(notification.findUnique).toHaveBeenCalledWith({
      where: { id: 'notif-9' },
      select: { id: true, createdAt: true },
    });
    expect(notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          event: { in: ['stock.low'] },
          AND: [
            PERSONAL_CLAUSE('staff-1'),
            { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: 'notif-9' } }] },
          ],
          opsReads: { none: { staffId: 'staff-1' } },
        },
      }),
    );
  });

  it('listOpsFeedFor answers nothing for a cursor that names no row, not the first page again', async () => {
    notification.findMany.mockClear();
    notification.findUnique.mockResolvedValueOnce(null);
    expect(await repo.listOpsFeedFor(['stock.low'], 'staff-1', 5, undefined, { after: 'gone' })).toEqual([]);
    expect(notification.findMany).not.toHaveBeenCalled();
  });

  it('listOpsFeedFor reads a decision filed for nobody only for an event the reader may decide, and at their depots', async () => {
    notification.findMany.mockResolvedValue([]);
    await repo.listOpsFeedFor(['LEAVE_SUBMITTED'], 'staff-1', 5, undefined, { decidable: ['LEAVE_SUBMITTED'] });
    expect(notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { event: { in: ['LEAVE_SUBMITTED'] }, AND: [PERSONAL_CLAUSE('staff-1', ['LEAVE_SUBMITTED'])] },
      }),
    );
    // Tied to depots, the same row is theirs only at one of them: a row with no depot is an unscoped reader's alone.
    await repo.listOpsFeedFor(['LEAVE_SUBMITTED'], 'staff-1', 5, ['d1'], { decidable: ['LEAVE_SUBMITTED'] });
    expect(notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          event: { in: ['LEAVE_SUBMITTED'] },
          AND: [DEPOT_CLAUSE(['d1']), PERSONAL_CLAUSE('staff-1', ['LEAVE_SUBMITTED'], ['d1'])],
        },
      }),
    );
    // Nothing to decide, nothing read that was filed for nobody.
    await repo.listOpsFeedFor(['LEAVE_SUBMITTED'], 'staff-1', 5, ['d1'], { decidable: [] });
    expect(notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { event: { in: ['LEAVE_SUBMITTED'] }, AND: [DEPOT_CLAUSE(['d1']), PERSONAL_CLAUSE('staff-1')] },
      }),
    );
  });

  it('findOpsFor, markOpsRead and markAllOpsRead read a decision through the same rule as the feed', async () => {
    const decidable = ['LEAVE_SUBMITTED'];
    const clause = [DEPOT_CLAUSE(['d1']), PERSONAL_CLAUSE('staff-1', decidable, ['d1'])];
    notification.findFirst.mockResolvedValue(null);
    await repo.findOpsFor('n1', decidable, 'staff-1', ['d1'], decidable);
    expect(notification.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { event: { in: decidable }, AND: [...clause, { id: 'n1' }] } }),
    );
    await repo.markOpsRead('n1', decidable, 'staff-1', ['d1'], decidable);
    expect(notification.findFirst).toHaveBeenLastCalledWith({
      where: { event: { in: decidable }, AND: [...clause, { id: 'n1' }] },
      select: { id: true },
    });
    notification.findMany.mockResolvedValue([]);
    await repo.markAllOpsRead(decidable, 'staff-1', 50, ['d1'], decidable);
    expect(notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { event: { in: decidable }, AND: clause } }),
    );
  });

  it('findOpsFor reads one row through the same filter as the feed, with the reader receipt', async () => {
    const readAt = new Date('2026-01-02');
    notification.findFirst.mockResolvedValueOnce({ ...notifRow(), opsReads: [{ readAt }] });
    const row = await repo.findOpsFor('notif-1', ['stock.low'], 'staff-1', ['d1']);
    expect(notification.findFirst).toHaveBeenLastCalledWith({
      where: {
        event: { in: ['stock.low'] },
        AND: [{ OR: [{ depotId: { in: ['d1'] } }, { depotId: null }] }, PERSONAL_CLAUSE('staff-1'), { id: 'notif-1' }],
      },
      include: { opsReads: { where: { staffId: 'staff-1' }, select: { readAt: true } } },
    });
    expect(row?.readAt).toEqual(readAt);
    expect(row).not.toHaveProperty('opsReads');
    notification.findFirst.mockResolvedValueOnce(null);
    expect(await repo.findOpsFor('nope', ['stock.low'], 'staff-1')).toBeNull();
  });

  it("findForCustomer reads one row of the customer's own inbox only", async () => {
    notification.findFirst.mockResolvedValueOnce(notifRow());
    expect((await repo.findForCustomer('notif-1', 'cust-1'))?.id).toBe('notif-1');
    expect(notification.findFirst).toHaveBeenLastCalledWith({ where: { id: 'notif-1', customerId: 'cust-1' } });
    notification.findFirst.mockResolvedValueOnce(null);
    expect(await repo.findForCustomer('notif-1', 'someone-else')).toBeNull();
  });

  it('markDelivery stores the device counts without failing on a purged row', async () => {
    notification.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(repo.markDelivery('gone', 3, 2)).resolves.toBeUndefined();
    expect(notification.updateMany).toHaveBeenLastCalledWith({ where: { id: 'gone' }, data: { devices: 3, delivered: 2 } });
  });

  it('markOpsRead upserts within the ops event set and keeps the first timestamp', async () => {
    const readAt = new Date('2026-01-02');
    notification.findFirst.mockResolvedValue({ id: 'notif-1' });
    opsNotificationRead.upsert.mockResolvedValue({ readAt });
    expect(await repo.markOpsRead('notif-1', ['stock.low'], 'staff-1')).toEqual(readAt);
    // Only a row the reader's own feed would show them.
    expect(notification.findFirst).toHaveBeenCalledWith({
      where: { event: { in: ['stock.low'] }, AND: [PERSONAL_CLAUSE('staff-1'), { id: 'notif-1' }] },
      select: { id: true },
    });
    expect(opsNotificationRead.upsert).toHaveBeenCalledWith({
      where: { notificationId_staffId: { notificationId: 'notif-1', staffId: 'staff-1' } },
      create: { notificationId: 'notif-1', staffId: 'staff-1' },
      update: {},
    });
  });

  it('markOpsRead returns null (and writes nothing) for a row outside the ops event set', async () => {
    notification.findFirst.mockResolvedValue(null);
    expect(await repo.markOpsRead('notif-1', ['stock.low'], 'staff-1')).toBeNull();
    expect(opsNotificationRead.upsert).not.toHaveBeenCalled();
  });

  it('markAllOpsRead inserts the feed window, skipping rows already read', async () => {
    notification.findMany.mockResolvedValue([{ id: 'notif-1' }, { id: 'notif-2' }]);
    opsNotificationRead.createMany.mockResolvedValue({ count: 1 });
    expect(await repo.markAllOpsRead(['stock.low'], 'staff-1', 50, ['depot-a'])).toBe(1);
    // CRM-06: the window is the feed's: this depot (or none) and not somebody else's personal rows.
    expect(notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([{ OR: [{ depotId: { in: ['depot-a'] } }, { depotId: null }] }]),
        }),
      }),
    );
    expect(opsNotificationRead.createMany).toHaveBeenCalledWith({
      data: [
        { notificationId: 'notif-1', staffId: 'staff-1' },
        { notificationId: 'notif-2', staffId: 'staff-1' },
      ],
      skipDuplicates: true,
    });
  });

  it('markAllOpsRead short-circuits on an empty feed', async () => {
    notification.findMany.mockResolvedValue([]);
    expect(await repo.markAllOpsRead(['stock.low'], 'staff-1', 50)).toBe(0);
    expect(opsNotificationRead.createMany).not.toHaveBeenCalled();
  });
});

describe('BroadcastPrismaRepository', () => {
  const depotBroadcast = {
    create: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
  };
  const depotBroadcastRead = {
    upsert: jest.fn(),
  };
  const prisma = { depotBroadcast, depotBroadcastRead } as unknown as PrismaService;
  const repo = new BroadcastPrismaRepository(prisma);
  const bcastRow = () => ({
    id: 'bc-1',
    depotId: 'depot-1',
    title: 'Shift change',
    body: 'Report at 7am',
    level: 'URGENT',
    createdBy: 'mgr-1',
    createdAt: new Date('2026-01-01'),
  });

  beforeEach(() => jest.clearAllMocks());

  it('create persists and maps the level enum', async () => {
    depotBroadcast.create.mockResolvedValue(bcastRow());
    const record = await repo.create({
      depotId: 'depot-1',
      title: 'Shift change',
      body: 'Report at 7am',
      level: BroadcastLevel.URGENT,
      createdBy: 'mgr-1',
    });
    expect(depotBroadcast.create).toHaveBeenCalledWith({
      data: {
        depotId: 'depot-1',
        title: 'Shift change',
        body: 'Report at 7am',
        level: 'URGENT',
        createdBy: 'mgr-1',
      },
    });
    expect(record.level).toBe(BroadcastLevel.URGENT);
  });

  it('findById maps the row when present', async () => {
    depotBroadcast.findUnique.mockResolvedValue({ ...bcastRow(), level: 'INFO' });
    const record = await repo.findById('bc-1');
    expect(depotBroadcast.findUnique).toHaveBeenCalledWith({ where: { id: 'bc-1' } });
    expect(record?.level).toBe(BroadcastLevel.INFO);
  });

  it('findById returns null when absent', async () => {
    depotBroadcast.findUnique.mockResolvedValue(null);
    expect(await repo.findById('missing')).toBeNull();
  });

  it('listForCourier annotates readAt from the read receipt', async () => {
    const readAt = new Date('2026-02-01');
    depotBroadcast.findMany.mockResolvedValue([
      { ...bcastRow(), reads: [{ readAt }] },
      { ...bcastRow(), id: 'bc-2', reads: [] },
    ]);
    const rows = await repo.listForCourier('depot-1', 'courier-1', 10);
    expect(depotBroadcast.findMany).toHaveBeenCalledWith({
      where: { depotId: 'depot-1' },
      orderBy: { createdAt: 'desc' },
      take: 10,
      include: { reads: { where: { courierId: 'courier-1' }, select: { readAt: true } } },
    });
    expect(rows[0].readAt).toBe(readAt);
    expect(rows[1].readAt).toBeNull();
  });

  it('markRead upserts an idempotent read receipt', async () => {
    depotBroadcastRead.upsert.mockResolvedValue({});
    const readAt = new Date('2026-02-01');
    await repo.markRead('bc-1', 'courier-1', readAt);
    expect(depotBroadcastRead.upsert).toHaveBeenCalledWith({
      where: { broadcastId_courierId: { broadcastId: 'bc-1', courierId: 'courier-1' } },
      create: { broadcastId: 'bc-1', courierId: 'courier-1', readAt },
      update: {},
    });
  });
});

describe('PushSubscriptionPrismaRepository', () => {
  const webPushSubscription = {
    upsert: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    deleteMany: jest.fn(),
  };
  const prisma = { webPushSubscription } as unknown as PrismaService;
  const repo = new PushSubscriptionPrismaRepository(prisma);
  const subRow = () => ({
    id: 'sub-1',
    customerId: 'cust-1',
    endpoint: 'https://push.example/abc',
    p256dh: 'key',
    auth: 'secret',
    extra: 'ignored',
  });
  const subData = {
    customerId: 'cust-1',
    endpoint: 'https://push.example/abc',
    p256dh: 'key',
    auth: 'secret',
  };

  beforeEach(() => jest.clearAllMocks());

  it('upsert registers/re-points an endpoint and maps the record', async () => {
    webPushSubscription.upsert.mockResolvedValue(subRow());
    const record = await repo.upsert(subData);
    expect(webPushSubscription.upsert).toHaveBeenCalledWith({
      where: { endpoint: 'https://push.example/abc' },
      create: subData,
      update: { customerId: 'cust-1', p256dh: 'key', auth: 'secret' },
    });
    expect(record).toEqual({
      id: 'sub-1',
      customerId: 'cust-1',
      endpoint: 'https://push.example/abc',
      p256dh: 'key',
      auth: 'secret',
    });
  });

  it('findByEndpoint maps the row or answers null', async () => {
    webPushSubscription.findUnique.mockResolvedValueOnce(subRow()).mockResolvedValueOnce(null);
    expect((await repo.findByEndpoint('https://push.example/abc'))?.id).toBe('sub-1');
    expect(webPushSubscription.findUnique).toHaveBeenCalledWith({
      where: { endpoint: 'https://push.example/abc' },
    });
    expect(await repo.findByEndpoint('gone')).toBeNull();
  });

  it('listForCustomer maps every row', async () => {
    webPushSubscription.findMany.mockResolvedValue([subRow(), { ...subRow(), id: 'sub-2' }]);
    const rows = await repo.listForCustomer('cust-1');
    expect(webPushSubscription.findMany).toHaveBeenCalledWith({ where: { customerId: 'cust-1' } });
    expect(rows).toHaveLength(2);
    expect(rows[1].id).toBe('sub-2');
  });

  it('deleteByEndpoint removes matching subscriptions', async () => {
    webPushSubscription.deleteMany.mockResolvedValue({ count: 1 });
    await repo.deleteByEndpoint('https://push.example/abc');
    expect(webPushSubscription.deleteMany).toHaveBeenCalledWith({
      where: { endpoint: 'https://push.example/abc' },
    });
  });
});

/*
 * UU PDP item 13 — forget one person, now rather than when a window expires.
 *
 * `docs/AUDIT_L3.md` §4.2 counted what "when the window expires" left standing here: 3.033
 * rows in `notifications` and 17 in `campaign_recipients`, each keyed on a phone number the
 * owner had asked us to forget. Delete `erasePerson` and every case below fails.
 */
describe('NotificationPrismaRepository.erasePerson', () => {
  const notification = { deleteMany: jest.fn() };
  const campaignRecipient = { deleteMany: jest.fn() };
  const webPushSubscription = { deleteMany: jest.fn() };
  const savedSegment = { findMany: jest.fn(), update: jest.fn() };
  const waMessage = { deleteMany: jest.fn() };
  const waOptInCode = { deleteMany: jest.fn() };
  const waConsent = { deleteMany: jest.fn(), updateMany: jest.fn() };
  const $transaction = jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops));
  const prisma = {
    notification,
    campaignRecipient,
    webPushSubscription,
    savedSegment,
    waMessage,
    waOptInCode,
    waConsent,
    $transaction,
  } as unknown as PrismaService;
  const repo = new NotificationPrismaRepository(prisma);

  beforeEach(() => {
    jest.clearAllMocks();
    notification.deleteMany.mockResolvedValue({ count: 3033 });
    campaignRecipient.deleteMany.mockResolvedValue({ count: 17 });
    webPushSubscription.deleteMany.mockResolvedValue({ count: 2 });
    savedSegment.findMany.mockResolvedValue([]);
    waMessage.deleteMany.mockResolvedValue({ count: 0 });
    waOptInCode.deleteMany.mockResolvedValue({ count: 0 });
    waConsent.deleteMany.mockResolvedValue({ count: 0 });
  });

  // HD-12/HD-13: the WhatsApp log and codes go, the grants go, the STOP rows stay but lose the customer link.
  it('erases the WhatsApp log, codes and grants, and unlinks the STOP rows that stay', async () => {
    waMessage.deleteMany.mockResolvedValue({ count: 4 });
    waOptInCode.deleteMany.mockResolvedValue({ count: 1 });
    waConsent.deleteMany.mockResolvedValue({ count: 2 });
    expect(await repo.erasePerson('cust-1', '0812345678901')).toBe(3052 + 7);
    const match = [{ customerId: 'cust-1' }, { phone: '62812345678901' }];
    expect(waMessage.deleteMany).toHaveBeenCalledWith({ where: { OR: match } });
    expect(waOptInCode.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ customerId: 'cust-1' }, { usedPhone: '62812345678901' }] },
    });
    expect(waConsent.deleteMany).toHaveBeenCalledWith({ where: { granted: true, OR: match } });
    expect(waConsent.updateMany).toHaveBeenCalledWith({ where: { customerId: 'cust-1' }, data: { customerId: null } });
  });

  it('matches on id OR phone, in one transaction, and totals the rows', async () => {
    expect(await repo.erasePerson('cust-1', '+628111')).toBe(3052);

    expect($transaction).toHaveBeenCalledTimes(2);
    // OR, not AND: a campaign recipient who never registered has a phone and no id, and
    // that is exactly the row the audit counted.
    // CRM-8: every stored spelling of the number is matched.
    expect(notification.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ customerId: 'cust-1' }, { phone: { in: expect.arrayContaining(['+628111']) } }] },
    });
    expect(campaignRecipient.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ customerId: 'cust-1' }, { phone: { in: expect.arrayContaining(['+628111']) } }] },
    });
    // A device endpoint belongs to one person and to nothing else.
    expect(webPushSubscription.deleteMany).toHaveBeenCalledWith({ where: { customerId: 'cust-1' } });
  });

  // CRM-8: the person leaves every saved segment that named them; the segment stays.
  it('removes the customer id from saved segments that list it', async () => {
    savedSegment.findMany.mockResolvedValue([
      { id: 'seg-1', conditions: { tier: 'GOLD', customerIds: ['cust-1', 'cust-2'] } },
    ]);
    expect(await repo.erasePerson('cust-1', null)).toBe(3053);
    expect(savedSegment.findMany).toHaveBeenCalledWith({
      where: { conditions: { path: ['customerIds'], array_contains: ['cust-1'] } },
    });
    expect(savedSegment.update).toHaveBeenCalledWith({
      where: { id: 'seg-1' },
      data: { conditions: { tier: 'GOLD', customerIds: ['cust-2'] } },
    });

    // A malformed row with no list at all is left with an empty one, never an error.
    savedSegment.findMany.mockResolvedValue([{ id: 'seg-2', conditions: { tier: 'GOLD' } }]);
    await repo.erasePerson('cust-1', null);
    expect(savedSegment.update).toHaveBeenLastCalledWith({
      where: { id: 'seg-2' },
      data: { conditions: { tier: 'GOLD', customerIds: [] } },
    });
  });

  it('falls back to the id alone when no phone is known', async () => {
    await repo.erasePerson('cust-1', null);
    expect(notification.deleteMany).toHaveBeenCalledWith({ where: { OR: [{ customerId: 'cust-1' }] } });
  });
});
