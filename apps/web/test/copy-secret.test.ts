// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SECRET_ON_CLIPBOARD_MS, copySecret } from '@/lib/copy-secret';

const writeText = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});
afterEach(() => vi.useRealTimers());

it('takes the secret back off the clipboard after a minute, and not before', async () => {
  await copySecret('hm_live_1');
  await vi.advanceTimersByTimeAsync(SECRET_ON_CLIPBOARD_MS - 1);
  expect(writeText.mock.calls).toEqual([['hm_live_1']]);
  await vi.advanceTimersByTimeAsync(1);
  expect(writeText.mock.calls).toEqual([['hm_live_1'], ['']]);
});

it('waits for the page to come back when the minute ends in another app', async () => {
  await copySecret('hm_live_1');
  writeText.mockRejectedValueOnce(new DOMException('Document is not focused.', 'NotAllowedError'));
  await vi.advanceTimersByTimeAsync(SECRET_ON_CLIPBOARD_MS);
  expect(writeText).toHaveBeenCalledTimes(2);

  window.dispatchEvent(new Event('focus'));
  expect(writeText).toHaveBeenCalledTimes(3);
  expect(writeText).toHaveBeenLastCalledWith('');
});

it('waits for a touch where the browser takes nothing less', async () => {
  await copySecret('hm_live_1');
  writeText.mockRejectedValue(new DOMException('No user activation.', 'NotAllowedError'));
  await vi.advanceTimersByTimeAsync(SECRET_ON_CLIPBOARD_MS);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(0);
  expect(writeText).toHaveBeenCalledTimes(3);

  writeText.mockResolvedValue(undefined);
  window.dispatchEvent(new Event('pointerup'));
  await vi.advanceTimersByTimeAsync(0);
  expect(writeText).toHaveBeenCalledTimes(4);
  window.dispatchEvent(new Event('pointerup')); // taken back: nothing left to do
  expect(writeText).toHaveBeenCalledTimes(4);
});

it('tells the caller when nothing was copied, and then has nothing to take back', async () => {
  writeText.mockRejectedValueOnce(new Error('blocked'));
  await expect(copySecret('hm_live_1')).rejects.toThrow('blocked');
  await vi.advanceTimersByTimeAsync(SECRET_ON_CLIPBOARD_MS);
  expect(writeText).toHaveBeenCalledTimes(1);
});
