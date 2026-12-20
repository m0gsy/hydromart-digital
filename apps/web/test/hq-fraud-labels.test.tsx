// @vitest-environment jsdom
//
// The fraud queue printed an ACCOUNT flag as the customer's 36-character account id. It reads the
// label admin-service resolved (the account's name, the masked phone when it has none), and says
// what kind of thing it is when there is nothing readable.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, toast } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), toast: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post },
  ApiError: class ApiError extends Error {},
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/hq/fraud',
  useSearchParams: () => new URLSearchParams(),
}));

import { ConfirmProvider } from '@/components/confirm';
import { LocaleProvider } from '@/lib/locale-context';
import HqFraudPage from '@/app/hq/fraud/page';

const Wrap = ({ children }: { children: React.ReactNode }) => (
  <LocaleProvider>
    <ConfirmProvider>{children}</ConfirmProvider>
  </LocaleProvider>
);

const ACCOUNT_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const ORDER_ID = 'cccccccc-3333-4333-8333-333333333333';

const flag = (over: Record<string, unknown>) => ({
  id: 'f-1',
  entityType: 'ACCOUNT',
  entityRef: ACCOUNT_ID,
  score: 70,
  level: 'MEDIUM',
  signals: ['3 refund dalam 30 hari'],
  status: 'OPEN',
  decisionReason: null,
  createdAt: '2026-12-20T01:00:00.000Z',
  ...over,
});

beforeEach(() => {
  get.mockReset();
  post.mockReset().mockResolvedValue({});
  toast.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe('/hq/fraud names what was flagged', () => {
  it('shows the account name, never the account id', async () => {
    get.mockResolvedValue([flag({ entityLabel: 'Budi Fiktif' })]);
    render(<HqFraudPage />, { wrapper: Wrap });
    expect(await screen.findByText('Budi Fiktif')).toBeTruthy();
    expect(screen.queryByText(new RegExp(ACCOUNT_ID))).toBeNull();
  });

  it('shows the masked phone the server sends for an account with no name', async () => {
    get.mockResolvedValue([flag({ entityLabel: '0812****0000' })]);
    render(<HqFraudPage />, { wrapper: Wrap });
    expect(await screen.findByText('0812****0000')).toBeTruthy();
  });

  it('says what kind of thing it is when nothing readable came back', async () => {
    get.mockResolvedValue([
      flag({ id: 'f-1', entityLabel: null }),
      flag({ id: 'f-2', entityType: 'ORDER', entityRef: ORDER_ID, entityLabel: null }),
    ]);
    render(<HqFraudPage />, { wrapper: Wrap });
    expect(await screen.findByText('Akun tanpa nama')).toBeTruthy();
    expect(screen.getByText('Pesanan tanpa nomor')).toBeTruthy();
    expect(screen.queryByText(new RegExp(ACCOUNT_ID))).toBeNull();
    expect(screen.queryByText(new RegExp(ORDER_ID))).toBeNull();
  });

  it('keeps a readable order reference', async () => {
    get.mockResolvedValue([
      flag({ entityType: 'ORDER', entityRef: 'HM-261220-001', entityLabel: 'HM-261220-001' }),
    ]);
    render(<HqFraudPage />, { wrapper: Wrap });
    expect(await screen.findByText('HM-261220-001')).toBeTruthy();
  });

  it('names the account in the confirmation message after a decision', async () => {
    get.mockResolvedValue([flag({ entityLabel: 'Budi Fiktif' })]);
    render(<HqFraudPage />, { wrapper: Wrap });
    await userEvent.click(await screen.findByRole('button', { name: 'Tinjau' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Budi Fiktif ditandai ditinjau', 'success'));
    expect(toast).not.toHaveBeenCalledWith(expect.stringContaining(ACCOUNT_ID), expect.anything());
  });
});
