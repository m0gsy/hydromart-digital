import { Logger } from '@nestjs/common';

import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import { ConsoleOtpDeliveryAdapter } from '../../src/infrastructure/otp-delivery/console-otp-delivery.adapter';
import { SmsOtpDeliveryAdapter } from '../../src/infrastructure/otp-delivery/sms-otp-delivery.adapter';
import { ZenzivaOtpDeliveryAdapter } from '../../src/infrastructure/otp-delivery/zenziva-otp-delivery.adapter';
import {
  OtpGatewayRejectedError,
  OtpGatewayUnreachableError,
} from '../../src/application/ports/otp-delivery.port';
import { buildTestConfig } from '../support/fakes';

const message = {
  phone: '+6281234567890',
  code: '123456',
  purpose: OtpPurpose.REGISTRATION,
  ttlSeconds: 300,
};

describe('OTP delivery adapters', () => {
  afterEach(() => jest.restoreAllMocks());

  it('console adapter logs without throwing', async () => {
    const adapter = new ConsoleOtpDeliveryAdapter();
    await expect(adapter.send(message)).resolves.toBeUndefined();
  });

  describe('SmsOtpDeliveryAdapter', () => {
    const config = buildTestConfig({
      OTP_DELIVERY_CHANNEL: 'sms',
      SMS_API_BASE_URL: 'https://sms.example.com',
      SMS_API_TOKEN: 'sms-token',
    });

    it('posts a message with the sender id', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue({ ok: true, text: async () => '' } as Response);
      const adapter = new SmsOtpDeliveryAdapter(config);

      await adapter.send(message);
      const [, init] = fetchMock.mock.calls[0];
      const body = JSON.parse((init as RequestInit).body as string);
      expect(body.to).toBe('+6281234567890');
      expect(body.from).toBe('HYDROMART');
      expect(body.text).toContain('123456');
    });

    it('throws when SMS delivery fails', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValue({ ok: false, status: 400, text: async () => 'bad' } as Response);
      const adapter = new SmsOtpDeliveryAdapter(config);
      await expect(adapter.send(message)).rejects.toThrow(/SMS/);
    });

    /*
     * WHICH failure, not just that one happened. The caller decides on this: a gateway that
     * answered "no" sent nothing, so the stored challenge can go and the customer may ask
     * again at once; a gateway that never answered may have sent it anyway, and deleting the
     * challenge would invalidate a code already on their phone.
     */
    it('an answered rejection is REJECTED, so the challenge can be cleared', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValue({ ok: false, status: 400, text: async () => 'bad' } as Response);
      await expect(new SmsOtpDeliveryAdapter(config).send(message)).rejects.toBeInstanceOf(
        OtpGatewayRejectedError,
      );
    });

    it('a transport failure is UNREACHABLE, because the send may have happened', async () => {
      jest.spyOn(global, 'fetch').mockRejectedValue(new TypeError('network down'));
      await expect(new SmsOtpDeliveryAdapter(config).send(message)).rejects.toBeInstanceOf(
        OtpGatewayUnreachableError,
      );
    });

    // The deadline exists so the browser (15s) never gives up before the server does.
    it('aborts on its own deadline rather than waiting for the gateway', async () => {
      jest.useFakeTimers();
      jest.spyOn(global, 'fetch').mockImplementation(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            (init as RequestInit)?.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          }),
      );
      const promise = new SmsOtpDeliveryAdapter(config).send(message).catch((e) => e as Error);
      jest.advanceTimersByTime(8000);
      await expect(promise).resolves.toBeInstanceOf(OtpGatewayUnreachableError);
      jest.useRealTimers();
    });
  });

  describe('ZenzivaOtpDeliveryAdapter', () => {
    const config = buildTestConfig({
      OTP_DELIVERY_CHANNEL: 'zenziva',
      ZENZIVA_BASE_URL: 'https://console.zenziva.net',
      ZENZIVA_USERKEY: 'zen-userkey',
      ZENZIVA_PASSKEY: 'zen-passkey',
    });

    function mockZenziva(body: unknown, ok = true, status = 200): jest.SpyInstance {
      return jest.spyOn(global, 'fetch').mockResolvedValue({
        ok,
        status,
        json: async () => body,
        text: async () => '',
      } as Response);
    }

    function sentForm(fetchMock: jest.SpyInstance): URLSearchParams {
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      return new URLSearchParams(init.body as string);
    }

    it('posts form-encoded credentials to the sendOTP endpoint', async () => {
      const fetchMock = mockZenziva({ status: '1', text: 'Success' });
      await new ZenzivaOtpDeliveryAdapter(config).send(message);

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://console.zenziva.net/masking/api/sendOTP/');
      expect((init.headers as Record<string, string>)['Content-Type']).toBe(
        'application/x-www-form-urlencoded',
      );
      const form = sentForm(fetchMock);
      expect(form.get('userkey')).toBe('zen-userkey');
      expect(form.get('passkey')).toBe('zen-passkey');
    });

    // Accounts are stored E.164; Zenziva's API takes the local 08… form.
    it('sends the destination in local format', async () => {
      const fetchMock = mockZenziva({ status: '1' });
      await new ZenzivaOtpDeliveryAdapter(config).send(message);
      expect(sentForm(fetchMock).get('to')).toBe('081234567890');
    });

    it('uses the registration copy for a registration challenge', async () => {
      const fetchMock = mockZenziva({ status: '1' });
      await new ZenzivaOtpDeliveryAdapter(config).send(message);
      const text = sentForm(fetchMock).get('message') ?? '';
      expect(text).toContain('Kode Verifikasi HYDROMART');
      expect(text).toContain('Kode OTP Anda adalah 123456.');
      expect(text).toContain('berlaku selama 5 menit');
      expect(text.length).toBeLessThanOrEqual(400);
    });

    it('uses the login copy for a login challenge', async () => {
      const fetchMock = mockZenziva({ status: '1' });
      await new ZenzivaOtpDeliveryAdapter(config).send({ ...message, purpose: OtpPurpose.LOGIN });
      const text = sentForm(fetchMock).get('message') ?? '';
      expect(text).toContain('Kode Login HYDROMART');
      expect(text).toContain('Masukkan kode OTP 123456 untuk melanjutkan login.');
      expect(text).toContain('Kode berlaku 5 menit.');
    });

    // Zenziva bills per 160-character segment; at 163 characters every login cost two SMS.
    // Checked at a two-digit TTL too, the longest the minutes text gets.
    it.each([300, 900])('keeps the login copy to one SMS (ttl %ss)', async (ttlSeconds) => {
      const fetchMock = mockZenziva({ status: '1' });
      await new ZenzivaOtpDeliveryAdapter(config).send({
        ...message,
        purpose: OtpPurpose.LOGIN,
        ttlSeconds,
      });
      expect((sentForm(fetchMock).get('message') ?? '').length).toBeLessThanOrEqual(160);
    });

    // HD-4: the owner of the number learns an authenticator is being set up on their account.
    it('uses the authenticator copy for an authenticator set-up', async () => {
      const fetchMock = mockZenziva({ status: '1' });
      await new ZenzivaOtpDeliveryAdapter(config).send({ ...message, purpose: OtpPurpose.TOTP_ENROLMENT });
      const text = sentForm(fetchMock).get('message') ?? '';
      expect(text).toContain('Kode Autentikator HYDROMART');
      expect(text).toContain('memasang aplikasi autentikator di akun Anda');
      expect(text).toContain('segera hubungi kantor pusat');
      expect(text.length).toBeLessThanOrEqual(400);
    });

    // F-002: for the owner of the number this may be the only sign that somebody is taking the account.
    it('warns the old number in one SMS, and never calls it a login code', async () => {
      const fetchMock = mockZenziva({ status: '1' });
      await new ZenzivaOtpDeliveryAdapter(config).send({ ...message, purpose: OtpPurpose.PHONE_CHANGE_OLD });
      const text = sentForm(fetchMock).get('message') ?? '';
      expect(text).toContain(message.code);
      expect(text).toContain('memindahkan akun Anda ke nomor lain');
      expect(text).toContain('Bukan Anda?');
      expect(text).not.toMatch(/login/i);
      expect(text.length).toBeLessThanOrEqual(160);
    });

    // Zenziva answers 200 even when it refuses the send; the real outcome is in `status`.
    it('throws when Zenziva returns a non-success status on a 200', async () => {
      mockZenziva({ status: '0', text: 'Insufficient balance' });
      await expect(new ZenzivaOtpDeliveryAdapter(config).send(message)).rejects.toThrow(/Zenziva/);
    });

    it('throws on a transport-level failure', async () => {
      mockZenziva(null, false, 502);
      await expect(new ZenzivaOtpDeliveryAdapter(config).send(message)).rejects.toThrow(/502/);
    });

    // "The code took minutes" needs to be told apart from "we handed it over minutes late", and a
    // success used to leave no trace. The line records how long Zenziva took to ACCEPT the send and
    // the reference it gave — never the body, which echoes the number and the code.
    describe('the accepted-send log line', () => {
      it('records how long acceptance took, the response field names, and a reference', async () => {
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
        mockZenziva({ status: '1', text: 'Success', messageId: 'abc-123' });
        await new ZenzivaOtpDeliveryAdapter(config).send(message);
        const line = log.mock.calls.map((c) => String(c[0])).join('\n');
        expect(line).toMatch(/Zenziva accepted the OTP send to \+6281\*{6}890 in \d+ms/);
        expect(line).toContain('response fields: status,text,messageId');
        expect(line).toContain('ref=abc-123');
      });

      it('never logs the number, the code or a value that looks like a phone number', async () => {
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
        mockZenziva({
          status: '1',
          to: '081234567890',
          message: 'Kode OTP Anda adalah 123456.',
          id: '081234567890',
        });
        await new ZenzivaOtpDeliveryAdapter(config).send(message);
        const line = log.mock.calls.map((c) => String(c[0])).join('\n');
        expect(line).toContain('response fields: status,to,message,id');
        expect(line).not.toContain('081234567890');
        expect(line).not.toContain('123456');
        expect(line).not.toContain('ref=');
      });

      // Zenziva's real messageId embeds the destination: `ot<number>_<suffix>`.
      it('never logs a reference that embeds the number', async () => {
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
        mockZenziva({ status: '1', messageId: 'ot6281234567890_mzdn17957522198841' });
        await new ZenzivaOtpDeliveryAdapter(config).send(message);
        const line = log.mock.calls.map((c) => String(c[0])).join('\n');
        expect(line).toContain('response fields: status,messageId');
        expect(line).toContain('to +6281******890');
        expect(line).not.toContain('6281234567890');
        expect(line).not.toContain('ref=');
      });

      it('accepts a numeric reference that is not phone-shaped', async () => {
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
        mockZenziva({ status: '1', trxid: 4815162 });
        await new ZenzivaOtpDeliveryAdapter(config).send(message);
        expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toContain('ref=4815162');
      });
    });
  });
});
