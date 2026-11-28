import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

import { WhatsappConsentService } from '../../src/application/services/whatsapp-consent.service';
import { CampaignChannel } from '../../src/domain/channel';
import { CampaignController } from '../../src/modules/campaign.controller';
import { WhatsappController } from '../../src/modules/whatsapp.controller';
import { WaMarketingGuard } from '../../src/modules/whatsapp.guards';
import { VoucherOfferHttpAdapter } from '../../src/infrastructure/http/voucher-offer.http.adapter';
import { CampaignPrismaRepository } from '../../src/infrastructure/prisma/campaign.prisma.repository';
import { WaMessagePrismaRepository } from '../../src/infrastructure/prisma/wa-message.prisma.repository';
import { FakeActivity, FakeCaps, FakeConsent, FakeDirectory, FakeMessages, FakeTx, WA_ENV, waConfig } from '../support/wa-fakes';

const ON = { ...WA_ENV, WA_MARKETING_ENABLED: 'true' };
const PHONE = '6281234567890';
const campaign = (over: object = {}) => ({ id: 'c1', name: 'n', channel: CampaignChannel.WHATSAPP, recipients: [], createdAt: new Date(), updatedAt: new Date(), ...over });

describe('CampaignController: WhatsApp routes (HD-24)', () => {
  const campaigns = {
    createWa: jest.fn().mockResolvedValue(campaign()),
    previewWa: jest.fn().mockResolvedValue({ eligible: 2 }),
    waResults: jest.fn().mockResolvedValue({ sent: 1 }),
    send: jest.fn().mockResolvedValue(campaign({ status: 'SENDING' })),
  };
  const controller = new CampaignController(campaigns as never);
  const hq = { sub: 'hq-1', role: 'MARKETING' } as never;
  const depotUser = { sub: 'm1', role: 'MANAGER' } as never;
  beforeEach(() => jest.clearAllMocks());

  it('drafts for a depot and for HQ, passing the schedule and the voucher on', async () => {
    const at = '2026-12-10T01:00:00.000Z';
    await controller.createForDepotWa(depotUser, { depotId: 'd1', name: 'N', voucherCode: 'V', scheduledFor: at } as never);
    expect(campaigns.createWa).toHaveBeenLastCalledWith('m1', { depotId: 'd1', name: 'N', voucherCode: 'V', segment: undefined, scheduledFor: new Date(at) });
    await controller.createWa(hq, { name: 'N', voucherCode: 'V' } as never);
    expect(campaigns.createWa).toHaveBeenLastCalledWith('hq-1', { depotId: null, name: 'N', voucherCode: 'V', segment: undefined, scheduledFor: null });
  });

  it('previews for a depot, and for the network only for HQ', async () => {
    await expect(controller.previewWa(depotUser, { depotId: 'd1' } as never)).resolves.toEqual({ eligible: 2 });
    expect(campaigns.previewWa).toHaveBeenLastCalledWith('d1', undefined);
    await controller.previewWa(hq, {} as never);
    expect(campaigns.previewWa).toHaveBeenLastCalledWith(null, undefined);
    expect(() => controller.previewWa(depotUser, {} as never)).toThrow(ForbiddenException);
  });

  it('reads results as HQ or as the depot manager who made the campaign', async () => {
    await controller.waResults('c1');
    expect(campaigns.waResults).toHaveBeenLastCalledWith('c1');
    await controller.myWaResults('c1', depotUser);
    expect(campaigns.waResults).toHaveBeenLastCalledWith('c1', 'm1');
  });

  it('Kirim names the approver', async () => {
    await controller.send('c1', hq);
    expect(campaigns.send).toHaveBeenCalledWith('c1', 'hq-1');
  });
});

describe('WaMarketingGuard and the promo routes', () => {
  it('is a 404 while promo is off', () => {
    expect(() => new WaMarketingGuard(waConfig({ ...WA_ENV })).canActivate()).toThrow(NotFoundException);
    expect(new WaMarketingGuard(waConfig(ON)).canActivate()).toBe(true);
  });

  it('the status carries `marketing`, and the promo switch goes to the consent service as the caller', async () => {
    const consent = { setPromo: jest.fn().mockResolvedValue({ promo: 'GRANTED' }) };
    const controller = new WhatsappController(waConfig(ON), consent as never, {} as never);
    expect(controller.status()).toEqual({ enabled: true, marketing: true, legalEntityName: expect.any(String) });
    expect(new WhatsappController(waConfig({ ...ON, WA_LEGAL_ENTITY_NAME: '' }), consent as never, {} as never).status().legalEntityName).toBe('');
    await expect(controller.setPromo({ sub: 'c1' } as never, { granted: true })).resolves.toEqual({ promo: 'GRANTED' });
    expect(consent.setPromo).toHaveBeenCalledWith('c1', true);
  });
});

describe('WhatsappConsentService: promo switch and STOP (HD-24)', () => {
  let consent: FakeConsent;
  let messages: FakeMessages;
  let caps: FakeCaps;
  const build = (env: Record<string, string> = ON) => {
    consent = new FakeConsent();
    messages = new FakeMessages();
    caps = new FakeCaps();
    return new WhatsappConsentService(waConfig(env), consent, new FakeTx(consent, messages, caps), new FakeActivity() as never, new FakeDirectory() as never);
  };
  const utility = (service: WhatsappConsentService) =>
    consent.append(service.row(PHONE, 'cust1', 'UTILITY', true, 'APP', 'u1', null));
  const queue = (key: string, category: string) =>
    messages.insertIfNew({
      notificationId: null, dedupeKey: key, customerId: null, phone: PHONE, waNumber: '1', category: category as never,
      templateName: 't', language: 'id', vars: {}, status: 'QUEUED', skipReason: null, monthKey: '2026-12',
    });

  it('needs the utility consent first, then writes a PROMO grant with its own text version, and off writes only a revoke', async () => {
    const service = build();
    await expect(service.setPromo('cust1', true)).rejects.toThrow('Aktifkan notifikasi WhatsApp dulu.');
    await utility(service);
    await expect(service.setPromo('cust1', true)).resolves.toEqual({ promo: 'GRANTED' });
    expect(consent.rows.at(-1)).toMatchObject({ purpose: 'MARKETING', granted: true, textVersion: '2026-12-03', source: 'APP', phone: PHONE });
    await expect(service.setPromo('cust1', false)).resolves.toEqual({ promo: 'STOPPED' });
    expect(consent.rows.filter((r) => r.purpose === 'UTILITY')).toHaveLength(1);
  });

  it('me() shows the promo state only while promo is on and there is a number', async () => {
    const on = build();
    expect(await on.me('cust1')).toEqual({ state: 'NONE', phone: null });
    await utility(on);
    expect(await on.me('cust1')).toMatchObject({ state: 'GRANTED', promo: 'NONE' });
    await on.setPromo('cust1', true);
    expect((await on.me('cust1')).promo).toBe('GRANTED');
    const off = build({ ...WA_ENV });
    await utility(off);
    expect(await off.me('cust1')).not.toHaveProperty('promo');
  });

  it("the AI web's number-2 STOP cancels the phone's queued promo and gives the cap back, utility untouched", async () => {
    const service = build();
    caps.setCap('MARKETING', { monthlyMessages: 5 });
    await caps.reserve('1', '2026-12', 'MARKETING');
    await queue('m1', 'MARKETING');
    await queue('u1', 'UTILITY');
    const stop = { eventId: 'e1', phone: PHONE, granted: false, recordedAt: '2026-12-06T01:00:00.000Z' };
    await expect(service.acceptOptOuts([stop])).resolves.toEqual({ accepted: 1, duplicates: 0 });
    expect(messages.rows.map((r) => r.status)).toEqual(['CANCELLED', 'QUEUED']);
    expect(caps.counters.get('1|2026-12|MARKETING')?.messages).toBe(0);
    await expect(service.acceptOptOuts([stop])).resolves.toEqual({ accepted: 0, duplicates: 1 });
    await queue('m2', 'MARKETING');
    await service.acceptOptOuts([{ ...stop, eventId: 'e2', granted: true }]);
    expect(messages.rows.find((r) => r.dedupeKey === 'm2')?.status).toBe('QUEUED');
  });
});

describe('VoucherOfferHttpAdapter', () => {
  const fetchMock = jest.fn();
  const adapter = (over: object = {}) =>
    new VoucherOfferHttpAdapter({ promoServiceUrl: 'http://promo:3010', internalServiceKey: 'k', ...over } as never);
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('is unavailable without a URL or the key', async () => {
    await expect(adapter({ promoServiceUrl: '' }).byCode('A')).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(adapter({ internalServiceKey: '' }).byCode('A')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 503 for a network error or a bad status, null for 404', async () => {
    fetchMock.mockRejectedValueOnce(new Error('boom'));
    await expect(adapter().byCode('A')).rejects.toBeInstanceOf(ServiceUnavailableException);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
    await expect(adapter().byCode('A')).rejects.toBeInstanceOf(ServiceUnavailableException);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 });
    await expect(adapter().byCode('A')).resolves.toBeNull();
  });

  it('reads the voucher with the internal key, mapping dates and nulls', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ id: 'v1', code: 'A B', discountType: 'FIXED', value: 5000, minSpend: 0, maxDiscount: null, validFrom: '2026-12-01T00:00:00.000Z', validUntil: null, depotId: 'd1', audience: 'PUBLIC', active: true, exhausted: true }),
    });
    const offer = await adapter().byCode('A B');
    expect(fetchMock).toHaveBeenCalledWith('http://promo:3010/api/v1/vouchers/internal/offer/A%20B', expect.objectContaining({ headers: { 'x-internal-key': 'k' } }));
    expect(offer).toEqual({ id: 'v1', code: 'A B', discountType: 'FIXED', value: 5000, minSpend: 0, maxDiscount: null, validFrom: new Date('2026-12-01T00:00:00.000Z'), validUntil: null, depotId: 'd1', audience: 'PUBLIC', active: true, exhausted: true });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 'v2', code: 'B', discountType: 'PERCENTAGE', value: 10, minSpend: 0, maxDiscount: 9000, audience: 'PUBLIC', active: false, exhausted: false }) });
    expect(await adapter().byCode('B')).toMatchObject({ maxDiscount: 9000, depotId: null, active: false, exhausted: false });
  });

  it('fails closed on a reply that is not the promised shape', async () => {
    const good = { id: 'v', code: 'A', discountType: 'FIXED', value: 1, minSpend: 0, audience: 'PUBLIC', active: true, exhausted: false };
    const bad: unknown[] = [null, 'x', { ...good, id: 5 }, { ...good, value: 'ten' }, { ...good, active: 'yes' }, { ...good, exhausted: undefined }, { ...good, maxDiscount: 'x' }, { ...good, validUntil: 'not a date' }, { ...good, validFrom: 7 }];
    for (const body of bad) {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => body });
      await expect(adapter().byCode('A')).rejects.toBeInstanceOf(ServiceUnavailableException);
    }
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json');
      },
    });
    await expect(adapter().byCode('A')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('config reads PROMO_SERVICE_URL trimmed', () => {
    expect(waConfig({ PROMO_SERVICE_URL: ' http://promo:3010 ' }).promoServiceUrl).toBe('http://promo:3010');
    // Nest's ConfigService falls back to process.env, and CI's unit-gate env sets PROMO_SERVICE_URL: unset it here.
    const saved = process.env.PROMO_SERVICE_URL;
    delete process.env.PROMO_SERVICE_URL;
    try {
      expect(waConfig({}).promoServiceUrl).toBe('');
    } finally {
      if (saved !== undefined) process.env.PROMO_SERVICE_URL = saved;
    }
  });
});

describe('Prisma repositories: WhatsApp campaign statements', () => {
  it('counts only promo that still counts, per phone, since a date', async () => {
    const waMessage = { findMany: jest.fn().mockResolvedValue([{ phone: 'a', createdAt: new Date(1) }, { phone: 'a', createdAt: new Date(2) }, { phone: 'b', createdAt: new Date(3) }]) };
    const repo = new WaMessagePrismaRepository({ waMessage } as never);
    const since = new Date(0);
    const out = await repo.marketingTimes(['a', 'b'], since);
    expect(waMessage.findMany).toHaveBeenCalledWith({
      where: { phone: { in: ['a', 'b'] }, category: 'MARKETING', status: { in: ['QUEUED', 'SENT', 'DELIVERED', 'READ'] }, createdAt: { gte: since } },
      select: { phone: true, createdAt: true },
      take: 20_000,
    });
    expect(out).toEqual(new Map([['a', [new Date(1), new Date(2)]], ['b', [new Date(3)]]]));
  });

  it('queues promo under a per-phone lock, only when the earlier promo still allows it', async () => {
    const tx = {
      $executeRaw: jest.fn(),
      waMessage: { findUnique: jest.fn(), findMany: jest.fn(), createMany: jest.fn() },
    };
    const repo = new WaMessagePrismaRepository({ $transaction: (cb: (t: unknown) => unknown) => cb(tx) } as never);
    const input = { phone: 'p', dedupeKey: 'k', vars: {} } as never;
    const now = new Date('2026-12-07T05:00:00Z');
    tx.waMessage.findUnique.mockResolvedValueOnce({ id: 'x' });
    await expect(repo.insertMarketingIfFrequencyOk(input, now, () => true)).resolves.toBe('DUPLICATE');
    tx.waMessage.findUnique.mockResolvedValue(null);
    tx.waMessage.findMany.mockResolvedValue([{ createdAt: new Date(1) }]);
    const seen = jest.fn().mockReturnValue(false);
    await expect(repo.insertMarketingIfFrequencyOk(input, now, seen)).resolves.toBe('FREQUENCY');
    expect(seen).toHaveBeenCalledWith([new Date(1)]);
    expect(tx.waMessage.createMany).not.toHaveBeenCalled();
    tx.waMessage.createMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(repo.insertMarketingIfFrequencyOk(input, now, () => true)).resolves.toBe('INSERTED');
    await expect(repo.insertMarketingIfFrequencyOk(input, now, () => true)).resolves.toBe('DUPLICATE');
    expect(tx.$executeRaw).toHaveBeenCalledTimes(4);
  });

  it('reads one campaign, and cancels one category only when asked', async () => {
    const waMessage = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() };
    const repo = new WaMessagePrismaRepository({ waMessage } as never);
    await repo.campaignMessages('camp');
    expect(waMessage.findMany).toHaveBeenLastCalledWith({ where: { campaignId: 'camp' }, select: { phone: true, status: true, skipReason: true, errorCode: true, sentAt: true }, take: 50_000 });
    await repo.cancelQueuedForPhone('p', 'MARKETING');
    expect(waMessage.findMany).toHaveBeenLastCalledWith({ where: { phone: 'p', status: 'QUEUED', category: 'MARKETING' }, take: 500 });
    await repo.cancelQueuedForPhone('p');
    expect(waMessage.findMany).toHaveBeenLastCalledWith({ where: { phone: 'p', status: 'QUEUED' }, take: 500 });
  });

  it('stores the WhatsApp fields of a campaign and leaves a channel out of the sweep query on request', async () => {
    const row = { id: 'x', name: 'n', channel: 'WHATSAPP', messageTemplate: 'm', status: 'DRAFT', totalRecipients: 1, sentCount: 0, failedCount: 0, createdBy: 'u', createdAt: new Date(), updatedAt: new Date(), sentAt: null, scheduledFor: null, source: 'STAFF', aiSuggestionId: null, aiReason: null, aiRequestHash: null, waTemplate: 'hm_promo_voucher', offerVoucherId: 'v1', offerSnapshot: { code: 'A' }, recipients: [] };
    const campaignDb = { create: jest.fn().mockResolvedValue(row), findMany: jest.fn().mockResolvedValue([row]) };
    const prisma = { campaign: campaignDb, $transaction: (cb: (tx: unknown) => unknown) => cb({ campaign: campaignDb }) };
    const repo = new CampaignPrismaRepository(prisma as never);
    const created = await repo.create({ createdBy: 'u', name: 'n', messageTemplate: 'm', recipients: [], channel: CampaignChannel.WHATSAPP, waTemplate: 'hm_promo_voucher', offerVoucherId: 'v1', offerSnapshot: { code: 'A' } });
    expect(campaignDb.create.mock.calls[0][0].data).toMatchObject({ channel: 'WHATSAPP', waTemplate: 'hm_promo_voucher', offerVoucherId: 'v1', offerSnapshot: { code: 'A' } });
    expect(created).toMatchObject({ waTemplate: 'hm_promo_voucher', offerSnapshot: { code: 'A' } });
    await repo.findSending(5, new Date(), [], CampaignChannel.WHATSAPP);
    expect(campaignDb.findMany.mock.calls[0][0].where).toMatchObject({ channel: { not: 'WHATSAPP' } });
    campaignDb.findMany.mockResolvedValue([{ ...row, offerSnapshot: undefined }]);
    expect((await repo.findSending(5, new Date()))[0].offerSnapshot).toBeNull();
  });
});
