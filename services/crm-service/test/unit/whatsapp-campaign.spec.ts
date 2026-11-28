import { ModuleRef } from '@nestjs/core';

import { CampaignService } from '../../src/application/services/campaign.service';
import { WhatsappCampaignService } from '../../src/application/services/whatsapp-campaign.service';
import { WhatsappConsentService } from '../../src/application/services/whatsapp-consent.service';
import { WhatsappService } from '../../src/application/services/whatsapp.service';
import { CampaignStatus } from '../../src/domain/campaign-status';
import { CampaignChannel } from '../../src/domain/channel';
import {
  CampaignDepotOnHoldError,
  NoRecipientsError,
  ScheduledInPastError,
  WaCapShortError,
  WaNeedsHqApprovalError,
  WaOfferInvalidError,
  WaStopListStaleError,
} from '../../src/domain/errors';
import { RecipientStatus } from '../../src/domain/recipient-status';
import { VoucherOffer, offerRefusal, offerSnapshot } from '../../src/domain/wa-offer';
import { WhatsappMarketingDelivery } from '../../src/infrastructure/notification/whatsapp-marketing.delivery';
import {
  FakeActivitySegment,
  FakeBroadcastDelivery,
  FakeCustomerDirectory,
  FakeHeldDepots,
  InMemoryCampaignRepository,
} from '../support/fakes';
import { FakeCaps, FakeConsent, FakeMessages, FakeSender, FakeTemplates, FakeTx, WA_ENV, waConfig } from '../support/wa-fakes';

const NOW = new Date('2026-12-07T05:00:00Z'); // Monday 12:00 WIB
const DAY = 24 * 60 * 60 * 1000;
const DEPOT = 'depot-1';
const MONTH = '2026-12';
const phoneOf = (i: number) => `62812000000${i}`;

const baseOffer = (over: Partial<VoucherOffer> = {}): VoucherOffer => ({
  id: 'v1',
  code: 'HEMAT10',
  discountType: 'PERCENTAGE',
  value: 10,
  minSpend: 50000,
  maxDiscount: 15000,
  validFrom: null,
  validUntil: new Date(NOW.getTime() + 10 * DAY),
  depotId: null,
  audience: 'PUBLIC',
  active: true,
  exhausted: false,
  ...over,
});

describe('offerRefusal and offerSnapshot', () => {
  it.each([
    ['no such voucher', null, 'NOT_FOUND'],
    ['switched off', baseOffer({ active: false }), 'INACTIVE'],
    ['granted to named customers', baseOffer({ audience: 'GRANTED' }), 'GRANTED_ONLY'],
    ['another depot', baseOffer({ depotId: 'depot-9' }), 'OTHER_DEPOT'],
    ['not started', baseOffer({ validFrom: new Date(NOW.getTime() + 1) }), 'NOT_STARTED'],
    ['no end date', baseOffer({ validUntil: null }), 'NO_END'],
    ['under 24 h left', baseOffer({ validUntil: new Date(NOW.getTime() + DAY - 1) }), 'ENDS_SOON'],
    ['already ended', baseOffer({ validUntil: new Date(NOW.getTime() - 1) }), 'EXPIRED'],
    ['used up', baseOffer({ exhausted: true }), 'EXHAUSTED'],
    ['this depot, started, 24 h left', baseOffer({ depotId: DEPOT, validFrom: NOW, validUntil: new Date(NOW.getTime() + DAY) }), null],
    ['network-wide voucher', baseOffer(), null],
  ])('%s', (_label, offer, expected) => {
    expect(offerRefusal(offer, DEPOT, NOW)).toBe(expected);
  });

  it('the sweep does not apply the 24 h rule: a still-valid voucher with hours left goes on', () => {
    const soon = baseOffer({ validUntil: new Date(NOW.getTime() + 3600_000) });
    expect(offerRefusal(soon, DEPOT, NOW)).toBe('ENDS_SOON');
    expect(offerRefusal(soon, DEPOT, NOW, true)).toBeNull();
    expect(offerRefusal(baseOffer({ validUntil: new Date(NOW.getTime() - 1) }), DEPOT, NOW, true)).toBe('EXPIRED');
  });

  it('a depot voucher cannot go in a network-wide campaign', () => {
    expect(offerRefusal(baseOffer({ depotId: DEPOT }), null, NOW)).toBe('OTHER_DEPOT');
  });

  it('writes the fixed parameters, the end date as WIB dd/mm/yyyy', () => {
    expect(offerSnapshot(baseOffer({ validUntil: new Date('2026-12-31T17:30:00Z') }) as VoucherOffer & { validUntil: Date }, 'Depot Cibubur')).toEqual({
      depotName: 'Depot Cibubur',
      offerText: 'diskon 10 persen maksimal Rp15.000 untuk belanja mulai Rp50.000',
      code: 'HEMAT10',
      validUntil: '01/01/2027',
    });
  });
});

interface Person {
  customerId: string;
  phone: string;
  name: string;
}

function build(env: Record<string, string> = { ...WA_ENV, WA_MARKETING_ENABLED: 'true' }) {
  const config = waConfig(env);
  const consent = new FakeConsent();
  const messages = new FakeMessages();
  const caps = new FakeCaps();
  const templates = new FakeTemplates();
  const sender = new FakeSender();
  const activity = new FakeActivitySegment();
  const directory = new FakeCustomerDirectory();
  const held = new FakeHeldDepots();
  held.known.set(DEPOT, 'Depot Cibubur');
  const prefs = {
    flags: new Map<string, boolean | 'down'>(),
    async marketingAllowed(id: string): Promise<boolean> {
      const f = this.flags.get(id) ?? true;
      if (f === 'down') throw new Error('customer-service down');
      return f;
    },
  };
  const offers = {
    offer: baseOffer() as VoucherOffer | null,
    down: false,
    async byCode(code: string): Promise<VoucherOffer | null> {
      if (this.down) throw new Error('promo-service down');
      return code ? this.offer : null;
    },
  };
  const consentService = new WhatsappConsentService(config, consent, new FakeTx(consent, messages, caps), activity, directory);
  const whatsapp = new WhatsappService(config, consent, messages, caps, templates, sender, consentService, {
    get: () => ({ notify: jest.fn() }),
  } as unknown as ModuleRef);
  const wa = new WhatsappCampaignService(config, consent, messages, caps, prefs as never, offers, activity);
  const delivery = new WhatsappMarketingDelivery(config, consent, messages, prefs as never, whatsapp);
  const repo = new InMemoryCampaignRepository();
  const service = new CampaignService(repo, new FakeBroadcastDelivery(), directory, activity, held, wa, delivery);
  let seq = 0;
  const grant = (phone: string, purpose: 'UTILITY' | 'MARKETING', granted: boolean, waNumber = '1', source = 'APP') =>
    consent.append({
      phone,
      customerId: 'c',
      waNumber,
      purpose,
      legalEntity: 'PT',
      granted,
      textVersion: '2026-12-03',
      source,
      sourceRef: `r${(seq += 1)}`,
      depotId: null,
      recordedAt: new Date(NOW.getTime() - 60 * DAY + seq),
    });
  const people: Person[] = [];
  /** A customer who ordered at the depot, with utility and promo consent unless told otherwise. */
  const addPerson = async (i: number, opts: { utility?: boolean; promo?: boolean; phone?: string } = {}): Promise<Person> => {
    const p = { customerId: `c${i}`, phone: opts.phone ?? `0812000000${i}`, name: i % 2 ? `Budi Santoso ${i}` : '' };
    people.push(p);
    directory.recipients.push(p);
    activity.customerIds.push(p.customerId);
    if (opts.utility !== false) await grant(phoneOf(i), 'UTILITY', true);
    if (opts.promo !== false) await grant(phoneOf(i), 'MARKETING', true);
    return p;
  };
  return { config, consentService, consent, messages, caps, templates, sender, activity, directory, held, prefs, offers, whatsapp, wa, delivery, repo, service, grant, addPerson, people };
}

type World = ReturnType<typeof build>;

async function ready(w: World, n = 3): Promise<void> {
  for (let i = 1; i <= n; i += 1) await w.addPerson(i);
  w.caps.setCap('MARKETING', { monthlyMessages: 100, rateIdr: 500 });
  await w.templates.ensure({ name: 'hm_promo_voucher', language: 'id', event: null, category: 'MARKETING', bodyParams: 5 });
  await w.templates.setStatus('hm_promo_voucher', 'id', 'APPROVED', null);
  await w.consent.stampPeer('AIWEB', new Date(), 0n);
}

const input = { depotId: DEPOT as string | null, name: 'Promo Desember', voucherCode: ' hemat10 ' };

beforeAll(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'],
  });
});
afterAll(() => jest.useRealTimers());
beforeEach(() => jest.setSystemTime(NOW));

describe('WhatsApp campaign: audience and preview', () => {
  it('counts who may be messaged and why the rest may not', async () => {
    const w = build();
    await ready(w, 1); // c1: eligible
    await w.addPerson(2, { promo: false }); // utility only
    await w.addPerson(3);
    await w.grant(phoneOf(3), 'MARKETING', false, '1', 'KEYWORD'); // STOPPED
    await w.addPerson(4);
    await w.messages.insertIfNew({
      notificationId: null, campaignId: 'old', dedupeKey: 'old1', customerId: 'c4', phone: phoneOf(4), waNumber: '1', category: 'MARKETING',
      templateName: 'hm_promo_voucher', language: 'id', vars: {}, status: 'QUEUED', skipReason: null, monthKey: MONTH,
    }); // already got a promo this week
    await w.addPerson(5);
    w.prefs.flags.set('c5', false); // promo switched off in customer-service
    await w.addPerson(6);
    w.prefs.flags.set('c6', 'down'); // unreadable: fails closed
    await w.addPerson(7, { phone: '12345' }); // not a mobile number
    const preview = await w.service.previewWa(DEPOT);
    expect(preview).toEqual({
      eligible: 1,
      excluded: { NO_CONSENT: 3, STOPPED: 1, FREQUENCY: 1, NO_ACCOUNT: 1 },
      estimatedCostIdr: 500,
      roomThisMonth: 100,
    });
  });

  it('holds everything while the AI web has not pulled the STOP list lately', async () => {
    const w = build();
    await ready(w, 1);
    w.consent.peer = { lastOkAt: new Date(NOW.getTime() - 600_000), lastSeq: 0n };
    await expect(w.service.previewWa(DEPOT)).rejects.toBeInstanceOf(WaStopListStaleError);
  });

  it('reads the whole network with no depot, narrowed by a named list, and says Tarif belum diisi without a rate', async () => {
    const w = build();
    await ready(w, 3);
    w.caps.setCap('MARKETING', { monthlyMessages: 100 });
    const preview = await w.service.previewWa(null, { customerIds: ['c1', 'c2'] });
    expect(preview).toMatchObject({ eligible: 2, estimatedCostIdr: null });
    expect(w.activity.lastConditions).toBeUndefined();
  });

  it('narrows by activity inside the depot', async () => {
    const w = build();
    await ready(w, 3);
    w.activity.customerIds = ['c1'];
    expect((await w.service.previewWa(DEPOT, { lapsedDays: 30 })).eligible).toBe(1);
    expect(w.activity.lastConditions).toEqual({ lapsedDays: 30, depotId: DEPOT });
  });

  it('has no room without a MARKETING cap row or while paused, and counts what this month already used', async () => {
    const w = build();
    await ready(w, 1);
    w.caps.caps.clear();
    expect((await w.service.previewWa(DEPOT)).roomThisMonth).toBe(0);
    w.caps.setCap('MARKETING', { monthlyMessages: 10, rateIdr: 100, paused: true });
    expect(await w.wa.room(NOW)).toEqual({ room: 0, rateIdr: 100 });
    w.caps.setCap('MARKETING', { monthlyMessages: 10 });
    await w.caps.reserve('1', MONTH, 'MARKETING');
    await w.caps.reserve('1', MONTH, 'MARKETING');
    expect((await w.service.previewWa(DEPOT)).roomThisMonth).toBe(8);
  });

  it('is a 404 while WA_MARKETING_ENABLED is blank, and without the WhatsApp half wired', async () => {
    const off = build({ ...WA_ENV });
    await expect(off.service.previewWa(DEPOT)).rejects.toThrow('Not Found');
    await expect(off.service.createWa('u', input)).rejects.toThrow('Not Found');
    await expect(off.service.waResults('x')).rejects.toThrow('Not Found');
    const w = build();
    const bare = new CampaignService(w.repo, new FakeBroadcastDelivery(), w.directory, w.activity, w.held);
    await expect(bare.previewWa(DEPOT)).rejects.toThrow('Not Found');
  });
});

describe('WhatsApp campaign: create and approval', () => {
  it('drafts a campaign for the eligible people with the offer fixed at create', async () => {
    const w = build();
    await ready(w, 3);
    await w.addPerson(4, { promo: false });
    const c = await w.service.createWa('depot-mgr', input);
    expect(c).toMatchObject({
      channel: CampaignChannel.WHATSAPP,
      status: CampaignStatus.DRAFT,
      waTemplate: 'hm_promo_voucher',
      offerVoucherId: 'v1',
      depotId: DEPOT,
      totalRecipients: 3,
      offerSnapshot: {
        depotName: 'Depot Cibubur',
        offerText: 'diskon 10 persen maksimal Rp15.000 untuk belanja mulai Rp50.000',
        code: 'HEMAT10',
        validUntil: '17/12/2026',
      },
    });
    expect(c.messageTemplate).toBe(
      'Halo {{name}}! Depot Cibubur punya promo untuk kamu: diskon 10 persen maksimal Rp15.000 untuk belanja mulai Rp50.000. Pakai kode HEMAT10 sebelum 17/12/2026. Balas STOP untuk berhenti menerima promo.',
    );
    expect(c.recipients.map((r) => r.phone).sort()).toEqual([phoneOf(1), phoneOf(2), phoneOf(3)]);
  });

  it('an HQ campaign for the network says Hydromart, and an unknown depot name falls back to it', async () => {
    const w = build();
    await ready(w, 1);
    const hq = await w.service.createWa('hq-1', { ...input, depotId: null });
    expect(hq.offerSnapshot?.depotName).toBe('Hydromart');
    expect(hq.depotId).toBeNull();
    w.held.known.clear();
    expect((await w.service.createWa('hq-1', input)).offerSnapshot?.depotName).toBe('Hydromart');
  });

  it('refuses an offer that cannot go out, a held depot, a past time, an empty audience and an unreadable depot list', async () => {
    const w = build();
    await ready(w, 1);
    w.offers.offer = baseOffer({ validUntil: null });
    await expect(w.service.createWa('u', input)).rejects.toMatchObject({ reason: 'NO_END' });
    w.offers.offer = null;
    await expect(w.service.createWa('u', input)).rejects.toBeInstanceOf(WaOfferInvalidError);
    w.offers.offer = baseOffer();
    w.offers.down = true;
    await expect(w.service.createWa('u', input)).rejects.toThrow('promo-service down');
    w.offers.down = false;
    w.held.held.add(DEPOT);
    await expect(w.service.createWa('u', input)).rejects.toBeInstanceOf(CampaignDepotOnHoldError);
    w.held.held.clear();
    await expect(w.service.createWa('u', { ...input, scheduledFor: new Date(NOW.getTime() - DAY) })).rejects.toBeInstanceOf(ScheduledInPastError);
    w.directory.recipients.length = 0;
    await expect(w.service.createWa('u', input)).rejects.toBeInstanceOf(NoRecipientsError);
  });

  it('a depot name that cannot be read is a 503, not a made-up name', async () => {
    const w = build();
    await ready(w, 1);
    w.held.depotsById = async () => {
      throw new Error('depot-service down');
    };
    await expect(w.service.createWa('u', input)).rejects.toThrow('Nama depot tidak bisa dibaca');
    w.held.fail = true;
    await expect(w.service.createWa('u', input)).rejects.toThrow(/tidak bisa dibaca/);
  });

  it('the depot cannot send its own; the creator cannot approve; a second HQ person can', async () => {
    const w = build();
    await ready(w, 3);
    const c = await w.service.createWa('depot-mgr', input);
    await expect(w.service.sendOwn(c.id, 'depot-mgr')).rejects.toBeInstanceOf(WaNeedsHqApprovalError);
    await expect(w.service.send(c.id, 'depot-mgr')).rejects.toMatchObject({ message: expect.stringContaining('orang HQ lain') });
    await expect(w.service.send(c.id)).rejects.toBeInstanceOf(WaNeedsHqApprovalError);
    expect((await w.repo.findById(c.id))!.status).toBe(CampaignStatus.DRAFT);
    const sent = await w.service.send(c.id, 'hq-2');
    expect(sent.status).toBe(CampaignStatus.SENDING);
  });

  it('Kirim re-checks the offer, the switch and the room', async () => {
    const w = build();
    await ready(w, 3);
    const c = await w.service.createWa('depot-mgr', input);
    w.offers.offer = baseOffer({ exhausted: true });
    await expect(w.service.send(c.id, 'hq-2')).rejects.toMatchObject({ reason: 'EXHAUSTED' });
    w.offers.offer = baseOffer();
    w.caps.setCap('MARKETING', { monthlyMessages: 2 });
    await expect(w.service.send(c.id, 'hq-2')).rejects.toMatchObject({ room: 2, needed: 3 });
    await expect(w.service.send(c.id, 'hq-2')).rejects.toBeInstanceOf(WaCapShortError);
    w.caps.caps.clear();
    await expect(w.service.send(c.id, 'hq-2')).rejects.toMatchObject({ room: 0 });
    w.caps.setCap('MARKETING', { monthlyMessages: 100 });
    await expect(w.wa.assertSendable({ ...c, createdBy: 'x', offerSnapshot: null }, 'hq-2', NOW)).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    const off = build({ ...WA_ENV });
    await expect(off.wa.assertSendable({ ...c, createdBy: 'x' }, 'hq-2', NOW)).rejects.toThrow('Not Found');
  });

  it('an in-app campaign still goes through send and sendOwn untouched', async () => {
    const w = build();
    await ready(w, 1);
    const c = await w.service.createForDepot('depot-mgr', DEPOT, 'Blast', 'Hi');
    expect((await w.service.sendOwn(c.id, 'depot-mgr')).status).toBe(CampaignStatus.SENDING);
  });
});

describe('WhatsApp campaign: the sweep', () => {
  const sweep = (w: World) => w.service.processSending(new Date());
  const launch = async (w: World, n = 3) => {
    await ready(w, n);
    const c = await w.service.createWa('depot-mgr', input);
    await w.service.send(c.id, 'hq-2');
    return c.id;
  };

  it('queues one message per recipient through the sender, each with its own name and the fixed offer', async () => {
    const w = build();
    const id = await launch(w, 2);
    const out = await sweep(w);
    expect(out).toMatchObject({ campaigns: 1, sent: 2, failed: 0, completed: 1 });
    expect(w.sender.templates).toEqual([
      { to: phoneOf(1), name: 'hm_promo_voucher', language: 'id', params: ['Budi', 'Depot Cibubur', expect.stringContaining('diskon 10 persen'), 'HEMAT10', '17/12/2026'] },
      { to: phoneOf(2), name: 'hm_promo_voucher', language: 'id', params: ['Pelanggan', 'Depot Cibubur', expect.any(String), 'HEMAT10', '17/12/2026'] },
    ]);
    expect(w.messages.rows.map((r) => [r.campaignId, r.dedupeKey, r.status])).toEqual([
      [id, `wa:mkt:${id}:${phoneOf(1)}`, 'SENT'],
      [id, `wa:mkt:${id}:${phoneOf(2)}`, 'SENT'],
    ]);
    expect(w.caps.counters.get(`1|${MONTH}|MARKETING`)?.messages).toBe(2);
    expect((await w.repo.findById(id))!.status).toBe(CampaignStatus.SENT);
  });

  it('a replayed sweep (the first died before it saved the recipient) sends nothing twice', async () => {
    const w = build();
    const id = await launch(w, 1);
    await sweep(w);
    const rec = (await w.repo.findById(id))!.recipients[0];
    await w.repo.recordRecipientResult(rec.id, RecipientStatus.PENDING, null, null);
    w.repo.campaigns[0].status = CampaignStatus.SENDING;
    expect(await sweep(w)).toMatchObject({ sent: 1, failed: 0 });
    expect(w.sender.templates).toHaveLength(1);
    expect(w.messages.rows).toHaveLength(1);
    expect(w.caps.counters.get(`1|${MONTH}|MARKETING`)?.messages).toBe(1);
  });

  it('two sweeps racing for one recipient queue one message and give the second cap unit back', async () => {
    const w = build();
    await launch(w, 1);
    const ctx = { campaignId: 'camp', template: 'hm_promo_voucher', customerId: 'c1', phone: phoneOf(1), params: { name: 'Budi', depotName: 'D', offerText: 'diskon', code: 'HEMAT10', validUntil: '17/12/2026' } };
    expect(await w.whatsapp.sendMarketing(ctx)).toBe('SENT');
    expect(await w.whatsapp.sendMarketing(ctx)).toBe('DUPLICATE');
    expect(w.caps.counters.get(`1|${MONTH}|MARKETING`)?.messages).toBe(1);
  });

  it('leaves WhatsApp campaigns alone while promo is off, outside 08-20 WIB and on Sunday, and still serves in-app ones', async () => {
    const w = build();
    const id = await launch(w, 1);
    const inApp = await w.service.createForDepot('depot-mgr', DEPOT, 'Blast', 'Hi');
    await w.service.sendOwn(inApp.id, 'depot-mgr');
    for (const at of ['2026-12-07T13:00:00Z', '2026-12-06T05:00:00Z', '2026-12-07T00:59:00Z']) {
      jest.setSystemTime(new Date(at));
      expect(await w.service.processSending(new Date(at))).toMatchObject({ campaigns: expect.any(Number) });
      expect(w.sender.templates).toHaveLength(0);
      expect((await w.repo.findById(id))!.recipients[0].status).toBe(RecipientStatus.PENDING);
    }
    expect((await w.repo.findById(inApp.id))!.status).toBe(CampaignStatus.SENT);
  });

  it('holds the campaign when the voucher stops being valid or cannot be read, and goes on when it is good again', async () => {
    const w = build();
    const id = await launch(w, 1);
    w.offers.offer = baseOffer({ validUntil: new Date(NOW.getTime() - 3600_000) });
    expect(await sweep(w)).toMatchObject({ held: 1, sent: 0, ok: false });
    w.offers.down = true;
    expect(await sweep(w)).toMatchObject({ held: 1, sent: 0 });
    w.offers.down = false;
    w.offers.offer = baseOffer();
    expect(await sweep(w)).toMatchObject({ sent: 1 });
    expect((await w.repo.findById(id))!.status).toBe(CampaignStatus.SENT);
  });

  it('keeps sending a voucher that is valid but ends in under 24 h', async () => {
    const w = build();
    await launch(w, 1);
    w.offers.offer = baseOffer({ validUntil: new Date(NOW.getTime() + 3600_000) });
    expect(await sweep(w)).toMatchObject({ sent: 1, held: 0 });
  });

  it('holds a recipient claimed after 20:00 (a batch claimed at 19:59 must not go out late), and a Sunday one', async () => {
    const w = build();
    await ready(w, 1);
    const ctx = { campaignId: 'k', waTemplate: 'hm_promo_voucher', params: {} };
    for (const at of ['2026-12-07T13:00:00Z', '2026-12-06T05:00:00Z']) {
      jest.setSystemTime(new Date(at));
      await expect(w.delivery.deliver(phoneOf(1), '', 'c1', ctx)).rejects.toMatchObject({ reason: 'HOURS' });
    }
    expect(w.sender.templates).toHaveLength(0);
  });

  it('two campaigns racing for one phone: exactly one message, the other is passed over for FREQUENCY', async () => {
    const w = build();
    await ready(w, 1);
    const params = { name: 'Budi', depotName: 'D', offerText: 'diskon', code: 'HEMAT10', validUntil: '17/12/2026' };
    const go = (campaignId: string) => w.delivery.deliver(phoneOf(1), '', 'c1', { campaignId, waTemplate: 'hm_promo_voucher', params });
    const out = await Promise.allSettled([go('A'), go('B')]);
    expect(out.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((out.find((o) => o.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ message: 'FREQUENCY' });
    expect(w.sender.templates).toHaveLength(1);
    expect(w.caps.counters.get(`1|${MONTH}|MARKETING`)?.messages).toBe(1);
    expect(w.messages.lockedInserts).toBe(2);
  });

  it('skips with the reason: a STOP, no consent, the promo flag, a promo already received this week', async () => {
    const w = build();
    const id = await launch(w, 4);
    await w.grant(phoneOf(1), 'MARKETING', false, '2', 'AIWEB'); // STOP on number 2 after the campaign was made
    w.consent.rows = w.consent.rows.filter((r) => !(r.phone === phoneOf(2) && r.purpose === 'MARKETING'));
    w.prefs.flags.set('c3', false);
    await w.messages.insertIfNew({
      notificationId: null, campaignId: 'other', dedupeKey: 'other4', customerId: 'c4', phone: phoneOf(4), waNumber: '1', category: 'MARKETING',
      templateName: 'hm_promo_voucher', language: 'id', vars: {}, status: 'QUEUED', skipReason: null, monthKey: MONTH,
    });
    const out = await sweep(w);
    expect(out).toMatchObject({ sent: 0, skipped: 4, failed: 0 });
    const reasons = (await w.repo.findById(id))!.recipients.map((r) => r.error).sort();
    expect(reasons).toEqual(['CATEGORY_OFF', 'FREQUENCY', 'NO_CONSENT', 'STOPPED']);
    expect(w.sender.templates).toHaveLength(0);
  });

  it('a STOP while the message still waits for Meta cancels it and gives the cap back', async () => {
    const w = build();
    const id = await launch(w, 1);
    w.sender.next = { ok: false, permanent: false, code: null, error: 'timeout' };
    await sweep(w);
    expect(w.messages.rows[0].status).toBe('QUEUED');
    expect(w.caps.counters.get(`1|${MONTH}|MARKETING`)?.messages).toBe(1);
    await w.consentService.revokePhone(phoneOf(1));
    expect(w.messages.rows[0].status).toBe('CANCELLED');
    expect(w.caps.counters.get(`1|${MONTH}|MARKETING`)?.messages).toBe(0);
    expect((await w.repo.findById(id))!.recipients[0].status).toBe(RecipientStatus.SENT);
  });

  it('waits (PENDING) when the STOP list is stale, then passes the person over after a day, never FAILED', async () => {
    const w = build();
    const id = await launch(w, 1);
    w.repo.campaigns[0].createdAt = NOW;
    w.consent.peer = { lastOkAt: new Date(NOW.getTime() - 600_000), lastSeq: 0n };
    expect(await sweep(w)).toMatchObject({ held: 1, sent: 0 });
    expect((await w.repo.findById(id))!.recipients[0]).toMatchObject({ status: RecipientStatus.PENDING, error: 'PEER_STOP_UNKNOWN' });
    jest.setSystemTime(new Date(NOW.getTime() + 25 * 3600_000)); // Tuesday 13:00 WIB, still stale
    expect(await sweep(w)).toMatchObject({ held: 0, skipped: 1, failed: 0 });
    expect((await w.repo.findById(id))!.recipients[0]).toMatchObject({ status: RecipientStatus.SKIPPED, error: 'PEER_STOP_UNKNOWN' });
  });

  it('waits when customer-service cannot say whether promo is wanted, and when the cap has no row, is paused or is full', async () => {
    const w = build();
    const id = await launch(w, 1);
    const status = async () => (await w.repo.findById(id))!.recipients[0];
    w.prefs.flags.set('c1', 'down');
    await sweep(w);
    expect(await status()).toMatchObject({ status: RecipientStatus.PENDING, error: 'PREFERENCE_UNAVAILABLE' });
    w.prefs.flags.clear();
    w.caps.caps.clear();
    await sweep(w);
    expect(await status()).toMatchObject({ status: RecipientStatus.PENDING, error: 'CAP' });
    w.caps.setCap('MARKETING', { monthlyMessages: 100, paused: true });
    await sweep(w);
    expect(await status()).toMatchObject({ status: RecipientStatus.PENDING, error: 'PAUSED' });
    w.caps.setCap('MARKETING', { monthlyMessages: 1 });
    await w.caps.reserve('1', MONTH, 'MARKETING');
    await sweep(w);
    expect(await status()).toMatchObject({ status: RecipientStatus.PENDING, error: 'CAP' });
    expect(w.messages.rows).toHaveLength(0);
  });

  it('a cap that shrank after approval lets exactly its room through and holds the rest', async () => {
    const w = build();
    await launch(w, 4);
    w.caps.setCap('MARKETING', { monthlyMessages: 2 });
    const out = await sweep(w);
    expect(out).toMatchObject({ sent: 2, held: 2 });
    expect(w.caps.counters.get(`1|${MONTH}|MARKETING`)?.messages).toBe(2);
  });

  it('records a permanent Meta refusal as FAILED and a passing one as accepted (the retry sweep owns it)', async () => {
    const w = build();
    const id = await launch(w, 2);
    w.sender.next = { ok: false, permanent: true, code: '131026', error: 'undeliverable' };
    expect(await sweep(w)).toMatchObject({ sent: 0, failed: 2, completed: 1 });
    expect((await w.repo.findById(id))!.status).toBe(CampaignStatus.COMPLETED_WITH_FAILURES);
    expect(w.caps.counters.get(`1|${MONTH}|MARKETING`)?.messages).toBe(0);
    const w2 = build();
    const id2 = await launch(w2, 1);
    w2.sender.next = { ok: false, permanent: false, code: null, error: 'timeout' };
    expect(await sweep(w2)).toMatchObject({ sent: 1, failed: 0 });
    expect(w2.messages.rows[0].status).toBe('QUEUED');
    expect((await w2.repo.findById(id2))!.recipients[0].status).toBe(RecipientStatus.SENT);
  });

  it('a template Meta has not approved is skipped, not sent', async () => {
    const w = build();
    const id = await launch(w, 1);
    await w.templates.setStatus('hm_promo_voucher', 'id', 'PAUSED', null);
    expect(await sweep(w)).toMatchObject({ skipped: 1 });
    expect((await w.repo.findById(id))!.recipients[0].error).toBe('CANCELLED');
  });

  it('a template parameter that is missing is a bad template (FAILED), never a half-filled message', async () => {
    const w = build();
    await launch(w, 1);
    expect(await w.whatsapp.sendMarketing({ campaignId: 'k', template: 'hm_promo_voucher', customerId: 'c1', phone: phoneOf(1), params: { name: 'Budi' } })).toBe('FAILED');
    expect(w.sender.templates).toHaveLength(0);
    expect(w.caps.counters.get(`1|${MONTH}|MARKETING`)?.messages).toBe(0);
  });

  it('a delivery called without its campaign context fails loudly', async () => {
    const w = build();
    await expect(w.delivery.deliver(phoneOf(1), '', 'c1')).rejects.toThrow('context missing');
  });
});

describe('WhatsApp campaign: results', () => {
  const wait = async (w: World, n = 3) => {
    await ready(w, n);
    const c = await w.service.createWa('depot-mgr', input);
    await w.service.send(c.id, 'hq-2');
    await w.service.processSending(new Date());
    return c.id;
  };

  it('reports a finished campaign from the log, the recipients and the consent ledger', async () => {
    const w = build();
    await ready(w, 4);
    const c = await w.service.createWa('depot-mgr', input);
    await w.service.send(c.id, 'hq-2');
    w.prefs.flags.set('c4', false); // skipped at send
    await w.service.processSending(new Date());
    const [m1, m2, m3] = w.messages.rows;
    await w.messages.applyStatus(m1.metaMessageId!, 'DELIVERED');
    await w.messages.applyStatus(m2.metaMessageId!, 'READ');
    await w.messages.applyStatus(m3.metaMessageId!, 'FAILED');
    m3.errorCode = '131026';
    w.messages.rows.push({ ...m1, id: 'f2', dedupeKey: 'f2', status: 'FAILED', errorCode: null, campaignId: c.id });
    w.messages.rows.push({ ...m1, id: 'q', dedupeKey: 'q', status: 'QUEUED', campaignId: c.id });
    w.messages.rows.push({ ...m1, id: 'c', dedupeKey: 'c', status: 'CANCELLED', campaignId: c.id, sentAt: null });
    w.messages.rows.push({ ...m1, id: 'x', dedupeKey: 'x', status: 'SENT', campaignId: 'other-campaign' });
    // m1 asked to stop 3 h after the message, m2 only two days after: only the first is "berhenti setelah pesan"
    await w.consent.append({ phone: m1.phone, customerId: 'c', waNumber: '1', purpose: 'MARKETING', legalEntity: 'PT', granted: false, textVersion: 'v', source: 'KEYWORD', sourceRef: 's1', depotId: null, recordedAt: new Date(NOW.getTime() + 3 * 3600_000) });
    await w.consent.append({ phone: m2.phone, customerId: 'c', waNumber: '1', purpose: 'MARKETING', legalEntity: 'PT', granted: false, textVersion: 'v', source: 'KEYWORD', sourceRef: 's2', depotId: null, recordedAt: new Date(NOW.getTime() + 2 * DAY) });
    await w.consent.append({ phone: m3.phone, customerId: 'c', waNumber: '1', purpose: 'UTILITY', legalEntity: 'PT', granted: false, textVersion: 'v', source: 'KEYWORD', sourceRef: 's3', depotId: null, recordedAt: new Date(NOW.getTime() + 3600_000) });
    const r = await w.service.waResults(c.id);
    expect(r).toMatchObject({
      queued: 1,
      sent: 2,
      delivered: 2,
      read: 1,
      failed: 2,
      failedCodes: { '131026': 1, UNKNOWN: 1 },
      cancelled: 1,
      skipped: { CATEGORY_OFF: 1 },
      stoppedAfter: 1,
      costIdr: 1000,
      ordersSince: null,
    });
  });

  it('a campaign that sent nothing has no orders figure and keeps a skipped person with no reason as UNKNOWN', async () => {
    const w = build();
    await ready(w, 1);
    const c = await w.service.createWa('depot-mgr', input);
    w.repo.campaigns[0].recipients[0].status = RecipientStatus.SKIPPED;
    expect(await w.service.waResults(c.id)).toMatchObject({ sent: 0, skipped: { UNKNOWN: 1 }, ordersSince: null, costIdr: 0 });
  });

  it('counts approximate orders once a full day has passed (at most 7 days), within the depot', async () => {
    const w = build();
    const id = await wait(w, 3);
    w.activity.customerIds = ['c1', 'c9'];
    jest.setSystemTime(new Date(NOW.getTime() + 2.5 * DAY));
    expect((await w.service.waResults(id)).ordersSince).toEqual({ days: 2, customers: 1 });
    expect(w.activity.lastConditions).toEqual({ recencyDays: 2, depotId: DEPOT });
    jest.setSystemTime(new Date(NOW.getTime() + 30 * DAY));
    expect((await w.service.waResults(id)).ordersSince?.days).toBe(7);
  });

  it('says nothing about orders for a network-wide campaign beyond the window, and survives order-service being down', async () => {
    const w = build();
    await ready(w, 1);
    const c = await w.service.createWa('hq-1', { ...input, depotId: null });
    await w.service.send(c.id, 'hq-2');
    await w.service.processSending(new Date());
    jest.setSystemTime(new Date(NOW.getTime() + 2 * DAY));
    await w.service.waResults(c.id);
    expect(w.activity.lastConditions).toEqual({ recencyDays: 2 });
    w.activity.down = true;
    expect((await w.service.waResults(c.id)).ordersSince).toBeNull();
  });

  it('a depot manager reads only their own, and an in-app campaign has no WhatsApp results', async () => {
    const w = build();
    const id = await wait(w, 1);
    await expect(w.service.waResults(id, 'depot-mgr')).resolves.toMatchObject({ sent: 1 });
    await expect(w.service.waResults(id, 'somebody-else')).rejects.toThrow('bukan milik');
    const inApp = await w.service.createForDepot('depot-mgr', DEPOT, 'Blast', 'Hi');
    await expect(w.service.waResults(inApp.id)).rejects.toThrow('Not Found');
  });

  it('works out the first name and the sweep gate', async () => {
    const w = build();
    await ready(w, 1);
    const c = await w.service.createWa('u', input);
    expect(w.wa.paramsFor(c, null).name).toBe('Pelanggan');
    expect(w.wa.paramsFor(c, '  Siti Aminah ').name).toBe('Siti');
    expect(await w.wa.offerStillValid({ ...c, offerSnapshot: null }, NOW)).toBe(false);
    expect(w.wa.sweepOpen(NOW)).toBe(true);
    expect(w.wa.sweepOpen(new Date('2026-12-07T13:00:00Z'))).toBe(false);
    expect(build({ ...WA_ENV }).wa.sweepOpen(NOW)).toBe(false);
  });
});
