// @vitest-environment jsdom
/**
 * 2026-11-25: 44 of the 56 staff who punched that week held only "Perkiraan" (Android's
 * approximate location), and with the HR fence off nothing told them so. The notice says it on
 * the two check-in screens, never blocks, never asks for a permission itself, and goes away once
 * the phone comes back from Settings switched to "Tepat".
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PreciseLocationNotice } from '@/components/hr/precise-location-notice';
import { id as idDict } from '@/lib/dictionaries/id';
import { LocaleProvider } from '@/lib/locale-context';

const N = idDict.hrFix.preciseLocation;

type Perms = { location?: string; coarseLocation?: string };

/** A native shell whose location permission reads as `perms`; records reads and requests. */
function shell(initial: Perms, open = vi.fn(() => Promise.resolve())) {
  let perms = initial;
  const checkPermissions = vi.fn(() => Promise.resolve(perms));
  const requestPermissions = vi.fn(() => Promise.resolve(perms));
  (window as unknown as { Capacitor?: unknown }).Capacitor = {
    Plugins: { Geolocation: { checkPermissions, requestPermissions }, AppSettings: { open } },
  };
  return {
    set: (next: Perms) => {
      perms = next;
    },
    checkPermissions,
    requestPermissions,
    open,
  };
}

/** The app went to the background (Settings) and came back: what lib/app-lifecycle hears. */
function backgroundAndReturn() {
  for (const state of ['hidden', 'visible'] as const) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const draw = () =>
  render(
    <LocaleProvider>
      <PreciseLocationNotice />
    </LocaleProvider>,
  );

afterEach(() => {
  Reflect.deleteProperty(window, 'Capacitor');
  Reflect.deleteProperty(document, 'visibilityState');
});

describe('PreciseLocationNotice', () => {
  it('says the phone is on "Perkiraan" and where to switch it', async () => {
    shell({ location: 'prompt', coarseLocation: 'granted' });
    draw();
    const notice = await screen.findByRole('status');
    expect(notice).toHaveTextContent(N.title);
    expect(notice).toHaveTextContent('Gunakan lokasi akurat');
  });

  it('reads a refused precise upgrade the same way', async () => {
    shell({ location: 'denied', coarseLocation: 'granted' });
    draw();
    expect(await screen.findByRole('status')).toHaveTextContent(N.title);
  });

  it('says nothing when precise location is granted', async () => {
    const s = shell({ location: 'granted', coarseLocation: 'granted' });
    draw();
    await waitFor(() => expect(s.checkPermissions).toHaveBeenCalled());
    await settle();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says nothing when no location is granted at all — that is the dialog’s job', async () => {
    const s = shell({ location: 'prompt', coarseLocation: 'prompt' });
    draw();
    await waitFor(() => expect(s.checkPermissions).toHaveBeenCalled());
    await settle();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says nothing in a browser, where there is no app permission to read', async () => {
    draw();
    await settle();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('never asks for a permission itself', async () => {
    const s = shell({ location: 'prompt', coarseLocation: 'granted' });
    draw();
    await screen.findByRole('status');
    expect(s.requestPermissions).not.toHaveBeenCalled();
  });

  // 2026-12-27: three phones at one depot were stuck here with orders waiting. Android had stopped
  // asking, and the way out was a path through Settings to read, remember and find.
  it('opens this app’s own page in the phone’s Settings, and asks for nothing', async () => {
    const s = shell({ location: 'denied', coarseLocation: 'granted' });
    draw();
    await userEvent.click(await screen.findByRole('button', { name: N.openSettings }));
    expect(s.open).toHaveBeenCalledTimes(1);
    expect(s.requestPermissions).not.toHaveBeenCalled();
    // Still true until the switch is made, so it still says so.
    expect(screen.getByRole('status')).toHaveTextContent(N.title);
  });

  it('keeps the written path on screen when the phone cannot open that page', async () => {
    const s = shell(
      { location: 'denied', coarseLocation: 'granted' },
      vi.fn(() => Promise.reject(new Error('no settings page'))),
    );
    draw();
    await userEvent.click(await screen.findByRole('button', { name: N.openSettings }));
    await settle();
    expect(s.open).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('Hydromart Ops');
  });

  it('goes away when the person comes back from Settings with "Tepat" on', async () => {
    const s = shell({ location: 'denied', coarseLocation: 'granted' });
    draw();
    await screen.findByRole('status');
    s.set({ location: 'granted', coarseLocation: 'granted' });
    backgroundAndReturn();
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('stops re-checking once the screen is gone', async () => {
    const s = shell({ location: 'denied', coarseLocation: 'granted' });
    const { unmount } = draw();
    await screen.findByRole('status');
    const reads = s.checkPermissions.mock.calls.length;
    unmount();
    backgroundAndReturn();
    await settle();
    expect(s.checkPermissions).toHaveBeenCalledTimes(reads);
  });
});
