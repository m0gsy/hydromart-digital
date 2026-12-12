// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, toast } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), toast: vi.fn() }));
vi.mock('@/lib/api', () => ({ api: { post, get, getCached: get }, ApiError: class ApiError extends Error {} }));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { LocaleProvider } from '@/lib/locale-context';
import { id as idDict } from '@/lib/dictionaries/id';
import HqVoucherFormPage from '@/app/hq/forms/voucher/page';

const T = idDict.hq.forms.voucher;
const PRODUCT = '0a1b2c3d-1111-4222-8333-444455556666';

const draw = () => render(<LocaleProvider><HqVoucherFormPage /></LocaleProvider>);

beforeEach(() => {
  post.mockReset().mockResolvedValue({});
  get.mockReset().mockImplementation(async (path: string) =>
    String(path).includes('categories')
      ? []
      : String(path).includes('/depots')
        ? { items: [], total: 0, page: 1, limit: 100 }
        : { items: [{ id: PRODUCT, name: 'Galon 19L' }], total: 1, page: 1, limit: 100 },
  );
});
afterEach(() => vi.clearAllMocks());

describe('hq voucher form · Gratis galon', () => {
  it('builds the galon ke-6 voucher: free unit, product scope, app only, auto-grant', async () => {
    const user = userEvent.setup();
    draw();
    await user.type(screen.getByLabelText(T.code), 'GALON6JTW');
    await user.click(screen.getByText(T.audienceGranted));
    await user.click(screen.getByText(T.freeUnit));
    await user.type(screen.getByLabelText(T.freeUnitValue), '1');
    await screen.findByRole('checkbox', { name: 'Galon 19L' });
    await user.click(await screen.findByRole('checkbox', { name: 'Galon 19L' }));
    await user.type(screen.getByLabelText(T.validFrom), '2026-12-05');
    await user.click(screen.getByLabelText(T.appOnly));
    await user.type(screen.getByLabelText(T.grantAfter), '5');
    await user.click(screen.getByRole('button', { name: T.publish }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]![1]).toMatchObject({
      code: 'GALON6JTW', audience: 'GRANTED', discountType: 'FREE_UNIT', value: 1,
      productId: PRODUCT, appOnly: true, grantAfterAppGallons: 5, maxDiscount: null,
    });
  });

  it('disables the threshold until the audience is "khusus pelanggan"', async () => {
    const user = userEvent.setup();
    draw();
    expect((screen.getByLabelText(T.grantAfter) as HTMLInputElement).disabled).toBe(true);
    await user.click(screen.getByText(T.audienceGranted));
    expect((screen.getByLabelText(T.grantAfter) as HTMLInputElement).disabled).toBe(false);
  });

  it('refuses FREE_UNIT without a scope before calling the server', async () => {
    const user = userEvent.setup();
    draw();
    await user.type(screen.getByLabelText(T.code), 'GALON6JTW');
    await user.click(screen.getByText(T.freeUnit));
    await user.type(screen.getByLabelText(T.freeUnitValue), '1');
    await user.click(screen.getByRole('button', { name: T.publish }));
    expect(await screen.findByText(T.needScope)).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  });
});
