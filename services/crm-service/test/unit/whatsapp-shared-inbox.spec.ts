import { ModuleRef } from '@nestjs/core';

import { WhatsappConsentService } from '../../src/application/services/whatsapp-consent.service';
import { WhatsappWebhookService } from '../../src/application/services/whatsapp-webhook.service';
import { WhatsappService } from '../../src/application/services/whatsapp.service';
import { envValidationSchema } from '../../src/config/env.validation';
import { verifyMetaSignature } from '../../src/domain/wa-signature';
import { WhatsappWebhookController } from '../../src/modules/whatsapp-webhook.controller';
import { FakeCaps, FakeConsent, FakeMessages, FakeSender, FakeActivity, FakeDirectory, FakeTemplates, FakeTx, WA_ENV, waConfig } from '../support/wa-fakes';

const PHONE = '6281234567890';
let n = 0;
const text = (body: string) => ({ id: `wamid.sh${(n += 1)}`, from: PHONE, type: 'text', text: { body } });
const payload = (value: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: '2222', changes: [{ field: 'messages', value: { metadata: { phone_number_id: '1111' }, ...value } }] }],
});

describe.each([
  ['shared inbox on', true],
  ['shared inbox off', false],
])('WhatsappWebhookService, %s', (_name, shared) => {
  let consent: FakeConsent;
  let messages: FakeMessages;
  let sender: FakeSender;
  let webhook: WhatsappWebhookService;

  beforeEach(() => {
    consent = new FakeConsent();
    messages = new FakeMessages();
    const caps = new FakeCaps();
    const templates = new FakeTemplates();
    sender = new FakeSender();
    caps.setCap('SERVICE', { monthlyMessages: 100 });
    caps.setCap('UTILITY', { monthlyMessages: 100 });
    const config = waConfig(shared ? { ...WA_ENV, WA_SHARED_INBOX: 'true' } : WA_ENV);
    const tx = new FakeTx(consent, messages, caps);
    const consentService = new WhatsappConsentService(config, consent, tx, new FakeActivity(), new FakeDirectory());
    const whatsapp = new WhatsappService(config, consent, messages, caps, templates, sender, consentService, { get: () => ({ notify: jest.fn() }) } as unknown as ModuleRef);
    webhook = new WhatsappWebhookService(config, consentService, whatsapp, tx, templates);
  });

  const register = async () => {
    await consent.createCode({ code: 'AB23CD45', kind: 'SELF', customerId: 'cust-1', depotId: null, createdBy: 'u1', expiresAt: new Date(Date.now() + 60_000) });
    await webhook.handle(payload({ messages: [text('DAFTAR AB23CD45')] }));
  };
  const granted = (purpose: string) => consent.rows.filter((r) => r.purpose === purpose).pop()?.granted;

  it('DAFTAR grants and replies either way', async () => {
    await register();
    expect(granted('UTILITY')).toBe(true);
    expect(sender.texts).toHaveLength(1);
  });

  it('STOP, PROMO, MULAI and chatter: ledger writes as always, replies only when the flag is off (chatter is rate-limited after the STOP reply)', async () => {
    await register();
    sender.texts.length = 0;
    await webhook.handle(payload({ messages: [text('PROMO')] }));
    expect(granted('MARKETING')).toBe(true);
    await webhook.handle(payload({ messages: [text('STOP')] }));
    expect(granted('UTILITY')).toBe(false);
    expect(granted('MARKETING')).toBe(false);
    await webhook.handle(payload({ messages: [text('MULAI')] }));
    expect(granted('UTILITY')).toBe(true);
    await webhook.handle(payload({ messages: [text('halo apa kabar')] }));
    expect(sender.texts).toHaveLength(shared ? 0 : 3);
  });

  it('a status for a wamid HD never stored: ignored when shared, still thrown when not', async () => {
    const run = webhook.handle(payload({ statuses: [{ id: 'wamid.ai-web', status: 'delivered', timestamp: '1795000000' }] }));
    if (shared) await expect(run).resolves.toBeUndefined();
    else await expect(run).rejects.toThrow('not stored yet');
  });
});

describe('shared inbox, a status racing our own markSent', () => {
  const build = (shared: boolean) => {
    const consent = new FakeConsent();
    const messages = new FakeMessages();
    const caps = new FakeCaps();
    const templates = new FakeTemplates();
    const config = waConfig(shared ? { ...WA_ENV, WA_SHARED_INBOX: 'true' } : WA_ENV);
    const tx = new FakeTx(consent, messages, caps);
    const consentService = new WhatsappConsentService(config, consent, tx, new FakeActivity(), new FakeDirectory());
    const whatsapp = new WhatsappService(config, consent, messages, caps, templates, new FakeSender(), consentService, { get: () => ({ notify: jest.fn() }) } as unknown as ModuleRef);
    return { messages, webhook: new WhatsappWebhookService(config, consentService, whatsapp, tx, templates) };
  };
  const status = (recipient?: string) => payload({ statuses: [{ id: 'wamid.race', status: 'delivered', timestamp: '1795000000', recipient_id: recipient }] });
  const queue = (messages: FakeMessages, ageMs = 60_000) =>
    messages.insertIfNew({ notificationId: null, dedupeKey: 'k1', customerId: 'c', phone: PHONE, waNumber: '1', category: 'UTILITY', templateName: 't', language: 'id', vars: {}, status: 'QUEUED', skipReason: null, monthKey: '2026-11' }).then(() => {
      messages.rows[0].createdAt = new Date(Date.now() - ageMs);
    });

  it('shared + our send in flight for that recipient: still throws so Meta retries, and the key rolls back', async () => {
    const { messages, webhook } = build(true);
    await queue(messages);
    await expect(webhook.handle(status(PHONE))).rejects.toThrow('not stored yet');
    expect(messages.inbound.has('wamid.race:delivered')).toBe(false);
  });

  it('shared + no recipient_id: any in-flight send counts', async () => {
    const { messages, webhook } = build(true);
    await queue(messages);
    await expect(webhook.handle(status())).rejects.toThrow('not stored yet');
  });

  it('shared + nothing in flight, another recipient, or a send older than 10 minutes: ignored', async () => {
    const none = build(true);
    await expect(none.webhook.handle(status(PHONE))).resolves.toBeUndefined();
    const other = build(true);
    await queue(other.messages);
    await expect(other.webhook.handle(status('6281999999999'))).resolves.toBeUndefined();
    const old = build(true);
    await queue(old.messages, 11 * 60_000);
    await expect(old.webhook.handle(status(PHONE))).resolves.toBeUndefined();
  });

  it('flag off: throws as today even with nothing in flight', async () => {
    await expect(build(false).webhook.handle(status(PHONE))).rejects.toThrow('not stored yet');
  });
});

describe('shared inbox, controller and signature', () => {
  it('answers 200 for a status of an unknown wamid when shared', async () => {
    const handle = jest.fn().mockResolvedValue(undefined);
    const controller = new WhatsappWebhookController(waConfig({ ...WA_ENV, WA_SHARED_INBOX: 'true' }), { handle } as unknown as WhatsappWebhookService);
    await expect(controller.receive({ entry: [] })).resolves.toEqual({ ok: true });
  });

  it('verifies the signature vector shared with the AI web repo', () => {
    const body = Buffer.from('{"object":"whatsapp_business_account","entry":[{"id":"WABA1","changes":[]}]}');
    const header = 'sha256=ec3c53b5cf3b7cce761f59d899beb3c14056aaf34e4441e9f713b58fd7e4dede';
    expect(verifyMetaSignature('shared-app-secret-00000000000000000000', body, header)).toBe(true);
    expect(verifyMetaSignature('other-secret', body, header)).toBe(false);
  });
});

describe('WA_SHARED_INBOX validation', () => {
  // Other keys may be missing here; only this key's own verdict matters.
  const check = (v: string) =>
    (envValidationSchema.validate({ WA_SHARED_INBOX: v }, { abortEarly: false, allowUnknown: true }).error?.details ?? []).find(
      (d) => d.path[0] === 'WA_SHARED_INBOX',
    );
  it.each(['', 'true', 'false', 'TRUE', ' true '])('accepts %p', (v) => expect(check(v)).toBeUndefined());
  it.each(['1', 'yes', 'on', 'tru'])('refuses %p instead of silently meaning off', (v) => expect(check(v)).toBeDefined());
});
