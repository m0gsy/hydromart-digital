// @vitest-environment jsdom
//
// F-035. An account made through the login screen of an older app has no consent on record: that
// screen did not say anything was agreed to. The app asks such a customer once per opening, and
// nobody else. A customer who agreed to older wording is NOT asked here (that notice lives in
// Akun, see consent-version-gap.test.tsx).
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, auth } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  auth: { customer: null as { id: string; role: string } | null },
}));

vi.mock('@/lib/api', () => ({ api: { get, post }, ApiError: class extends Error {} }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ customer: auth.customer, ready: true }) }));

import { ConsentPrompt } from '@/components/consent-prompt';
import { LocaleProvider } from '@/lib/locale-context';

const row = (purpose: string, decidedAt: string | null, mandatory = true) => ({
  purpose,
  granted: decidedAt !== null,
  mandatory,
  withdrawable: !mandatory,
  decidedAt,
  documentVersion: decidedAt ? '1.0' : null,
  outdated: decidedAt !== null,
});
const NEVER_ASKED = [row('TERMS', null), row('PRIVACY', null), row('MARKETING', null, false)];
const SAID_LONG_AGO = [
  row('TERMS', '2026-01-02T00:00:00.000Z'),
  row('PRIVACY', '2026-01-02T00:00:00.000Z'),
  row('MARKETING', null, false),
];

const show = () =>
  render(
    <LocaleProvider>
      <ConsentPrompt />
    </LocaleProvider>,
  );
const settled = () => waitFor(() => expect(get).toHaveBeenCalled());

beforeEach(() => {
  get.mockReset().mockResolvedValue(NEVER_ASKED);
  post.mockReset().mockResolvedValue({ purposes: [], mustAccept: false });
  auth.customer = { id: 'c1', role: 'CUSTOMER' };
});

describe('the consent screen', () => {
  it('asks a customer with no consent on record, naming both documents and the age statement', async () => {
    show();
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Kebijakan Privasi');
    expect(dialog).toHaveTextContent('Ketentuan Layanan');
    expect(dialog).toHaveTextContent('18 tahun');
    // Shown is not agreed: nothing is sent until the customer presses the button.
    expect(post).not.toHaveBeenCalled();
  });

  it('records the answer once and closes', async () => {
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Setuju' }));
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/auth/api/v1/account/consents/accept', {}, true);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('can be put off, and putting it off records nothing', async () => {
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Nanti saja' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(post).not.toHaveBeenCalled();
  });

  it('stays open with the reason when the answer could not be saved', async () => {
    post.mockRejectedValue(new Error('offline'));
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Setuju' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('leaves alone a customer who agreed to older wording', async () => {
    get.mockResolvedValue(SAID_LONG_AGO);
    show();
    await settled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('stays out of the way when the record cannot be read', async () => {
    get.mockRejectedValue(new Error('offline'));
    show();
    await settled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([[null], [{ id: 's1', role: 'STAFF_DEPOT' }]])('asks nothing of %o', async (who) => {
    auth.customer = who;
    show();
    await new Promise((r) => setTimeout(r, 20));
    expect(get).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
