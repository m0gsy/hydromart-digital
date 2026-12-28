// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A 0% scheme HQ entered raises no alarm, so the form must never write one nobody typed:
 * `Number('')` is 0, and a cleared field used to be sent as a 0% rate.
 */
const { get, getCached, post } = vi.hoisted(() => ({ get: vi.fn(), getCached: vi.fn(), post: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached, post },
  ApiError: class extends Error {},
}));
vi.mock('@/lib/locale-context', () => ({ useT: () => ({ t: (k: string) => k, locale: 'id' }) }));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/components/confirm', () => ({ useConfirm: () => ({ confirm: async () => true }) }));

import HqCommissionFormPage from '@/app/hq/forms/commission/page';

beforeEach(() => {
  getCached.mockResolvedValue({
    items: [
      { id: 'd1', code: 'A', name: 'Depot A' },
      { id: 'd2', code: 'B', name: 'Depot B' },
    ],
  });
  get.mockResolvedValue([{ depotId: 'd1', pct: 10 }]);
  post.mockReset().mockResolvedValue({});
});

describe('/hq/forms/commission', () => {
  it('sends a typed 0% and leaves out a cleared field', async () => {
    render(<HqCommissionFormPage />);
    const [a, b] = await screen.findAllByRole('spinbutton');

    fireEvent.change(a!, { target: { value: '' } });
    fireEvent.change(b!, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'hq.forms.commission.apply' }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({
      items: [{ depotId: 'd2', ownerName: 'Depot B', pct: 0 }],
    });
  });
});
