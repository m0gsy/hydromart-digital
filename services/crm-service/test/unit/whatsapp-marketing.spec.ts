import { ModuleRef } from '@nestjs/core';

import { localMonthKey } from '@hydromart/platform';

import { WhatsappConsentService } from '../../src/application/services/whatsapp-consent.service';
import { WhatsappService } from '../../src/application/services/whatsapp.service';
import { WA_CONSENT_TEXT_VERSION, WA_MARKETING_CONSENT_TEXT_VERSION, WaConsentRow, consentTextVersion } from '../../src/domain/wa-consent';
import { WA_MARKETING_LIMITS, describeVoucher, inWaMarketingHours, marketingEligibility, marketingFrequencyOk } from '../../src/domain/wa-marketing';
import { WA_MARKETING_SPECS, waSpecByName } from '../../src/domain/wa-templates';
import { FakeActivity, FakeCaps, FakeConsent, FakeDirectory, FakeMessages, FakeSender, FakeTemplates, FakeTx, WA_ENV, waConfig } from '../support/wa-fakes';

const PHONE = '6281234567890';
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-07T05:00:00Z'); // Monday 12:00 WIB

describe('describeVoucher', () => {
  it('writes percent with cap and minimum, fixed amounts and free shipping', () => {
    expect(describeVoucher({ discountType: 'PERCENTAGE', value: 10, minSpend: 50000, maxDiscount: 15000 })).toBe(
      'diskon 10 persen maksimal Rp15.000 untuk belanja mulai Rp50.000',
    );
    expect(describeVoucher({ discountType: 'PERCENTAGE', value: 5, minSpend: 0, maxDiscount: null })).toBe('diskon 5 persen');
    expect(describeVoucher({ discountType: 'FIXED', value: 1250000, minSpend: 0, maxDiscount: 9 })).toBe('potongan Rp1.250.000');
    // "Beli 1 Gratis 1": a campaign that hides the minimum sends people to a refusal.
    expect(describeVoucher({ discountType: 'FREE_UNIT', value: 1, minSpend: 0, maxDiscount: null, minUnits: 2 })).toBe(
      'gratis 1 galon dengan minimal beli 2 galon',
    );
    expect(describeVoucher({ discountType: 'FREE_SHIPPING', value: 0, minSpend: 20000, maxDiscount: null })).toBe(
      'gratis ongkir untuk belanja mulai Rp20.000',
    );
  });

  it('words a FREE_UNIT voucher as free units, not as free delivery', () => {
    expect(describeVoucher({ discountType: 'FREE_UNIT', value: 1, minSpend: 0, maxDiscount: null })).toBe('gratis 1 galon');
  });
});

describe('marketingFrequencyOk', () => {
  it('allows 1 per 7 days and 3 per 30; a message exactly 7 days old no longer counts', () => {
    expect(WA_MARKETING_LIMITS).toEqual({ perWeek: 1, perMonth: 3 });
    expect(marketingFrequencyOk([], NOW)).toBe(true);
    expect(marketingFrequencyOk([new Date(NOW.getTime() - 7 * DAY + 1)], NOW)).toBe(false);
    expect(marketingFrequencyOk([new Date(NOW.getTime() - 7 * DAY)], NOW)).toBe(true);
    const three = [8, 15, 29].map((d) => new Date(NOW.getTime() - d * DAY));
    expect(marketingFrequencyOk(three, NOW)).toBe(false);
    expect(marketingFrequencyOk([...three.slice(0, 2), new Date(NOW.getTime() - 30 * DAY)], NOW)).toBe(true);
  });
});

describe('inWaMarketingHours (WIB, no Sunday)', () => {
  const at = (iso: string) => inWaMarketingHours(new Date(iso));
  it('opens at 08:00 and closes at 20:00', () => {
    expect(at('2026-12-07T00:59:00Z')).toBe(false); // 07:59 WIB
    expect(at('2026-12-07T01:00:00Z')).toBe(true); // 08:00
    expect(at('2026-12-07T12:59:59Z')).toBe(true); // 19:59:59
    expect(at('2026-12-07T13:00:00Z')).toBe(false); // 20:00
  });
  it('never on Sunday, and the day is the WIB one, not the UTC one', () => {
    expect(at('2026-12-06T05:00:00Z')).toBe(false); // Sunday noon WIB
    expect(at('2026-12-05T17:30:00Z')).toBe(false); // Sunday 00:30 WIB, still Saturday in UTC
    expect(at('2026-12-06T17:30:00Z')).toBe(false); // Monday 00:30 WIB: night
    expect(at('2026-12-05T05:00:00Z')).toBe(true); // Saturday noon
  });
});

describe('marketingEligibility', () => {
  const row = (purpose: string, granted: boolean, seq: bigint, waNumber = '1'): WaConsentRow => ({
    seq,
    recordedAt: new Date(Date.UTC(2026, 10, 30) + Number(seq)),
    phone: PHONE,
    customerId: 'c',
    waNumber,
    purpose,
    granted,
    textVersion: '2026-12-03',
  });
  const rows = [row('UTILITY', true, 1n), row('MARKETING', true, 2n)];
  const base = {
    rows,
    phone: PHONE,
    peerLastOkAt: NOW as Date | null,
    now: NOW,
    maxAgeSeconds: 180,
    categoryMarketing: true as boolean | null,
    earlierMarketingAt: [] as Date[],
  };
  it.each([
    ['everything in order', {}, { ok: true }],
    ['no marketing grant', { rows: [row('UTILITY', true, 1n)] }, { ok: false, reason: 'NO_CONSENT' }],
    ['a newer STOP', { rows: [...rows, row('MARKETING', false, 3n, '2')] }, { ok: false, reason: 'STOPPED' }],
    ['stale AI web peer', { peerLastOkAt: new Date(NOW.getTime() - 181_000) }, { ok: false, reason: 'PEER_STOP_UNKNOWN' }],
    ['no utility grant', { rows: [row('MARKETING', true, 2n)] }, { ok: false, reason: 'NO_CONSENT' }],
    ['customer-service flag off', { categoryMarketing: false }, { ok: false, reason: 'CATEGORY_OFF' }],
    ['customer-service flag unknown fails closed', { categoryMarketing: null }, { ok: false, reason: 'CATEGORY_OFF' }],
    ['already got one this week', { earlierMarketingAt: [new Date(NOW.getTime() - DAY)] }, { ok: false, reason: 'FREQUENCY' }],
  ])('%s', (_label, over, expected) => {
    expect(marketingEligibility({ ...base, ...over })).toEqual(expected);
  });
});

describe('marketing consent text and template', () => {
  it('PROMO records its own version, UTILITY keeps the utility one', () => {
    expect(consentTextVersion('MARKETING')).toBe(WA_MARKETING_CONSENT_TEXT_VERSION);
    expect(consentTextVersion('UTILITY')).toBe(WA_CONSENT_TEXT_VERSION);
    expect(WA_MARKETING_CONSENT_TEXT_VERSION).not.toBe(WA_CONSENT_TEXT_VERSION);
  });
  it('the template body has one placeholder per parameter, and the sender finds it by name', () => {
    const spec = WA_MARKETING_SPECS.voucher;
    expect(spec.body.match(/\{\{\d\}\}/g)).toHaveLength(spec.params.length);
    // Meta's edge rule applies to marketing templates too (see wa-domain.spec.ts)
    expect(spec.body).not.toMatch(/\n|^[\s.,!?]*\{\{|\}\}[\s.,!?]*$/);
    expect(waSpecByName('hm_promo_voucher')).toEqual(spec);
    expect(waSpecByName('hm_order_confirmed')?.params).toEqual(['name', 'orderNumber']);
    expect(waSpecByName('nope')).toBeUndefined();
  });
});

describe('WhatsappService.deliver for MARKETING', () => {
  let consent: FakeConsent;
  let messages: FakeMessages;
  let caps: FakeCaps;
  let templates: FakeTemplates;
  let sender: FakeSender;
  let service: WhatsappService;
  const MONTH = localMonthKey(new Date());
  const build = (env: Record<string, string> = { ...WA_ENV, WA_MARKETING_ENABLED: 'true' }) => {
    const config = waConfig(env);
    const consentService = new WhatsappConsentService(config, consent, new FakeTx(consent, messages, caps), new FakeActivity(), new FakeDirectory());
    service = new WhatsappService(config, consent, messages, caps, templates, sender, consentService, {
      get: () => ({ notify: jest.fn() }),
    } as unknown as ModuleRef);
  };
  const grant = (purpose: string, granted: boolean, n: number, waNumber = '1', source = 'APP') =>
    consent.append({
      phone: PHONE, customerId: 'c', waNumber, purpose, legalEntity: 'PT', granted, textVersion: 'v', source,
      sourceRef: `r${n}`, depotId: null, recordedAt: new Date(Date.UTC(2026, 10, 30) + n),
    });
  const queue = async (templateName = 'hm_promo_voucher') => {
    await messages.insertIfNew({
      notificationId: null, dedupeKey: 'wa:mkt:c1:p', customerId: 'c', phone: PHONE, waNumber: '1', category: 'MARKETING',
      templateName, language: 'id',
      vars: { name: 'Budi', depotName: 'Depot A', offerText: 'diskon 10 persen', code: 'HEMAT10', validUntil: '31 Desember 2026' },
      status: 'QUEUED', skipReason: null, monthKey: MONTH,
    });
    await caps.reserve('1', MONTH, 'MARKETING');
    return (await messages.findByDedupeKey('wa:mkt:c1:p'))!;
  };
  const used = () => caps.counters.get(`1|${MONTH}|MARKETING`)?.messages;

  beforeEach(async () => {
    consent = new FakeConsent();
    messages = new FakeMessages();
    caps = new FakeCaps();
    templates = new FakeTemplates();
    sender = new FakeSender();
    caps.setCap('MARKETING', { monthlyMessages: 5 });
    await grant('UTILITY', true, 1);
    await grant('MARKETING', true, 2);
    await consent.stampPeer('AIWEB', new Date(), 0n);
    await templates.ensure({ name: 'hm_promo_voucher', language: 'id', event: null, category: 'MARKETING', bodyParams: 5 });
    await templates.setStatus('hm_promo_voucher', 'id', 'APPROVED', null);
    build();
  });

  it('sends the approved marketing template with its five parameters', async () => {
    await expect(service.deliver(await queue())).resolves.toBe('SENT');
    expect(sender.templates).toEqual([
      { to: PHONE, name: 'hm_promo_voucher', language: 'id', params: ['Budi', 'Depot A', 'diskon 10 persen', 'HEMAT10', '31 Desember 2026'] },
    ]);
  });

  it.each([
    ['OFF (WA_MARKETING_ENABLED blank)', () => build({ ...WA_ENV }), 'OFF'],
    ['a STOP between queue and call', () => grant('MARKETING', false, 3, '1', 'KEYWORD'), 'STOPPED'],
    ['a STOP from number 2', () => grant('MARKETING', false, 3, '2', 'AIWEB'), 'STOPPED'],
    ['no marketing grant', () => void consent.rows.splice(1, 1), 'NO_CONSENT'],
    ['no utility grant', () => void consent.rows.splice(0, 1), 'NO_CONSENT'],
    ['a stale AI web peer', () => void (consent.peer = { lastOkAt: new Date(Date.now() - 600_000), lastSeq: 0n }), 'PEER_STOP_UNKNOWN'],
    ['no peer at all', () => void (consent.peer = null), 'PEER_STOP_UNKNOWN'],
    ['template not APPROVED', () => templates.setStatus('hm_promo_voucher', 'id', 'PAUSED', null), 'TEMPLATE_NOT_APPROVED'],
    ['template unknown', () => void (templates.rows.length = 0), 'TEMPLATE_NOT_APPROVED'],
  ])('%s cancels, gives the cap back and keeps the reason', async (_label, arrange, reason) => {
    const queued = await queue();
    expect(used()).toBe(1);
    await arrange();
    await expect(service.deliver(queued)).resolves.toBe('CANCELLED');
    expect(await messages.findByDedupeKey('wa:mkt:c1:p')).toMatchObject({ status: 'CANCELLED', skipReason: reason });
    expect(used()).toBe(0);
    expect(sender.templates).toEqual([]);
  });

  it('a marketing row naming a template this code does not know is cancelled, never sent', async () => {
    await expect(service.deliver(await queue('hm_other'))).resolves.toBe('CANCELLED');
    expect(sender.templates).toEqual([]);
  });

  it('the utility path is unchanged: a STOP cancels without a reason', async () => {
    await consent.append({
      phone: PHONE, customerId: 'c', waNumber: '1', purpose: 'UTILITY', legalEntity: 'PT', granted: false, textVersion: 'v',
      source: 'KEYWORD', sourceRef: 'stop', depotId: null,
    });
    await messages.insertIfNew({
      notificationId: null, dedupeKey: 'u1', customerId: 'c', phone: PHONE, waNumber: '1', category: 'UTILITY',
      templateName: 'hm_order_confirmed', language: 'id', vars: {}, status: 'QUEUED', skipReason: null, monthKey: MONTH,
    });
    await expect(service.deliver((await messages.findByDedupeKey('u1'))!)).resolves.toBe('CANCELLED');
    expect((await messages.findByDedupeKey('u1'))!.skipReason).toBeNull();
  });
});

describe('WhatsApp config switch', () => {
  it('marketing needs WA_ENABLED, a complete set and WA_MARKETING_ENABLED=true', () => {
    expect(waConfig({ ...WA_ENV, WA_MARKETING_ENABLED: 'true' }).whatsapp.marketing).toBe(true);
    expect(waConfig({ ...WA_ENV, WA_MARKETING_ENABLED: 'TRUE ' }).whatsapp.marketing).toBe(true);
    expect(waConfig({ ...WA_ENV }).whatsapp.marketing).toBe(false);
    expect(waConfig({ ...WA_ENV, WA_MARKETING_ENABLED: 'true', WA_ENABLED: '' }).whatsapp.marketing).toBe(false);
    expect(waConfig({ ...WA_ENV, WA_MARKETING_ENABLED: 'true', WA_VERIFY_TOKEN: '' }).whatsapp.marketing).toBe(false);
    expect(waConfig({}).whatsapp.marketing).toBe(false);
  });
});
