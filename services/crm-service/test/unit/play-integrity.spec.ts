import { generateKeyPairSync } from 'node:crypto';

import { CrmConfigService } from '../../src/config/crm-config.service';
import { PlayIntegrity } from '../../src/infrastructure/google/play-integrity';
import { DeviceIntegrityController } from '../../src/modules/device-integrity.controller';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DECODE_URL = 'https://playintegrity.googleapis.com/v1/id.hydromart.ops:decodeIntegrityToken';
const HASH = 'a'.repeat(64);

const res = (status: number, body?: unknown) => ({
  status,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});
const config = (over = {}) =>
  ({
    fcm: { projectId: 'p', clientEmail: 'push@p.iam.gserviceaccount.com', privateKey, ...over },
  }) as unknown as CrmConfigService;

/** What Google answers for a real phone with the app from Play. */
const good = {
  requestDetails: { requestPackageName: 'id.hydromart.ops', requestHash: HASH, timestampMillis: String(Date.now()) },
  appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
  deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_BASIC_INTEGRITY', 'MEETS_DEVICE_INTEGRITY'] },
};

// F-005. A verdict is one line on a record somebody reads much later, so every way it can fail to be one
// has to say which way that was.
describe('PlayIntegrity', () => {
  const fetchMock = jest.fn();
  const realFetch = global.fetch;
  const google = (decoded: unknown, status = 200) =>
    fetchMock.mockImplementation(async (url: string) =>
      url === TOKEN_URL
        ? res(200, { access_token: 'ya29.TEST', expires_in: 3600 })
        : res(status, decoded),
    );
  const verdictOf = (tokenPayloadExternal: unknown) => {
    google({ tokenPayloadExternal });
    return new PlayIntegrity(config()).verdict('TOKEN', HASH);
  };

  beforeAll(() => {
    global.fetch = fetchMock as never;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });
  beforeEach(() => fetchMock.mockReset());

  it('has Google read the token with the account push already uses', async () => {
    await expect(verdictOf(good)).resolves.toBe('MEETS_DEVICE_INTEGRITY');

    const grant = new URLSearchParams(fetchMock.mock.calls[0][1].body);
    const claims = JSON.parse(
      Buffer.from(grant.get('assertion')!.split('.')[1]!, 'base64url').toString(),
    );
    expect(claims.scope).toBe('https://www.googleapis.com/auth/playintegrity');
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(DECODE_URL);
    expect(init.headers.Authorization).toBe('Bearer ya29.TEST');
    expect(JSON.parse(init.body)).toEqual({ integrity_token: 'TOKEN' });
  });

  it.each([
    [
      'the strongest level',
      { ...good, deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY', 'MEETS_STRONG_INTEGRITY'] } },
      'MEETS_STRONG_INTEGRITY',
    ],
    ['a rooted phone, for which Google leaves the level out', { ...good, deviceIntegrity: {} }, 'NO_INTEGRITY'],
    [
      'an app that was changed',
      { ...good, appIntegrity: { appRecognitionVerdict: 'UNRECOGNIZED_VERSION' } },
      'MEETS_DEVICE_INTEGRITY, UNRECOGNIZED_VERSION',
    ],
    ['a token that was used before', { requestDetails: good.requestDetails }, 'NO_INTEGRITY, UNEVALUATED'],
    [
      'a token from another punch',
      { ...good, requestDetails: { ...good.requestDetails, requestHash: 'b'.repeat(64) } },
      'WRONG_TOKEN',
    ],
    [
      'a token kept for later',
      { ...good, requestDetails: { ...good.requestDetails, timestampMillis: String(Date.now() - 11 * 60_000) } },
      'STALE_TOKEN',
    ],
    ['a token with no time', { ...good, requestDetails: { ...good.requestDetails, timestampMillis: undefined } }, 'STALE_TOKEN'],
    [
      'a token from another app',
      { ...good, requestDetails: { ...good.requestDetails, requestPackageName: 'com.other' } },
      'WRONG_TOKEN',
    ],
  ])('names %s', async (_what, payload, expected) => {
    await expect(verdictOf(payload)).resolves.toBe(expected);
  });

  it('says NOT_VERIFIED while the API is off, without an account, and when Google is down', async () => {
    google({ error: { status: 'PERMISSION_DENIED' } }, 403);
    await expect(new PlayIntegrity(config()).verdict('T', HASH)).resolves.toBe('NOT_VERIFIED');

    fetchMock.mockReset();
    await expect(new PlayIntegrity(config({ privateKey: '' })).verdict('T', HASH)).resolves.toBe(
      'NOT_VERIFIED',
    );
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockImplementation(async (url: string) => {
      if (url === TOKEN_URL) return res(200, { access_token: 'ya29.TEST' });
      throw new Error('ETIMEDOUT');
    });
    await expect(new PlayIntegrity(config()).verdict('T', HASH)).resolves.toBe('NOT_VERIFIED');
  });

  it('mints a new access token after Google refused the old one', async () => {
    google({}, 401);
    const play = new PlayIntegrity(config());
    await play.verdict('T', HASH);
    await play.verdict('T', HASH);
    expect(fetchMock.mock.calls.filter(([url]) => url === TOKEN_URL)).toHaveLength(2);
  });

  it('is what the internal route answers with', async () => {
    google({ tokenPayloadExternal: good });
    const controller = new DeviceIntegrityController(new PlayIntegrity(config()));
    await expect(controller.verdict({ token: 'T', requestHash: HASH })).resolves.toEqual({
      verdict: 'MEETS_DEVICE_INTEGRITY',
    });
  });
});
