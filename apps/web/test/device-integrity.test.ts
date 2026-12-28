// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { deviceIntegrityToken, prepareDeviceIntegrity } from '@/lib/device-integrity';

/** F-005: only the staff app asks, and nobody's punch waits on Google. */

const token = vi.fn();
const prepare = vi.fn();
const punch = ['in', '2026-12-28T01:00:00.000Z', -6.2, 106.8, 'data:x'] as const;

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_MOBILE_APP', 'ops');
  token.mockReset();
  prepare.mockReset().mockResolvedValue(undefined);
  (window as unknown as { Capacitor: unknown }).Capacitor = {
    Plugins: { DeviceIntegrity: { token, prepare } },
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
});

it('binds the token to the punch, the way the server works it out again', async () => {
  token.mockResolvedValue({ token: 'GOOGLE' });
  await expect(deviceIntegrityToken(punch)).resolves.toBe('GOOGLE');
  expect(token).toHaveBeenCalledWith({
    requestHash: createHash('sha256')
      .update('in|2026-12-28T01:00:00.000Z|-6.2|106.8|data:x')
      .digest('hex'),
  });
});

it('asks nothing in the customer app or a browser', async () => {
  for (const app of ['customer', '']) {
    vi.stubEnv('NEXT_PUBLIC_MOBILE_APP', app);
    await expect(deviceIntegrityToken(punch)).resolves.toBeUndefined();
    prepareDeviceIntegrity();
  }
  expect(token).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});

it('says why there is no token, so a phone without one stands out on the record', async () => {
  token.mockRejectedValueOnce(Object.assign(new Error('x'), { code: '-1' }));
  await expect(deviceIntegrityToken(punch)).resolves.toBe('error:-1');
  token.mockResolvedValueOnce({ token: 'x'.repeat(8193) }); // more than the services take
  await expect(deviceIntegrityToken(punch)).resolves.toBe('error:toolong');
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  await expect(deviceIntegrityToken(punch)).resolves.toBe('error:unavailable');
});

it('lets the punch go after three seconds without an answer', async () => {
  vi.useFakeTimers();
  token.mockReturnValue(new Promise(() => {}));
  const asked = deviceIntegrityToken(punch);
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(asked).resolves.toBe('error:timeout');
});
