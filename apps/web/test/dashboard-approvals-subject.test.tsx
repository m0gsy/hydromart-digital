// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The approval queue says what an item is about in words ("Shift kasir · 20 Des 2026"), taken
 * from `subjectLabel`. The reference behind it (`shift:<uuid>`, a gallon record id) builds
 * links only and is never printed; an item with no words shows no subject at all.
 */
const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, getCached: get, post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() },
  ApiError: class extends Error {},
}));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    locale: 'id',
  }),
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: 'MANAGER' }, ready: true }),
}));
vi.mock('@/lib/depot-context', () => ({
  useDepot: () => ({
    scopedId: 'd-1',
    selected: { id: 'd-1', code: 'JKT-01', name: 'Jakarta Pusat' },
    depots: [],
    ready: true,
  }),
}));
vi.mock('@/components/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/dashboard/decision-inbox', () => ({ DecisionInbox: () => null }));

import ApprovalsPage from '@/app/dashboard/approvals/page';

const SHIFT_REF = 'shift:3f2a9c1e-0000-4000-8000-00000000000a';

const item = (over: Record<string, unknown>) => ({
  id: 'a-1',
  depotId: 'd-1',
  type: 'COD_VARIANCE',
  status: 'PENDING',
  title: 'Selisih kas shift Budi Fiktif',
  submittedBy: 'u-9',
  subjectRef: SHIFT_REF,
  subjectLabel: 'Shift kasir · 20 Des 2026',
  amountIdr: -45_000,
  payload: { expected: 500_000, received: 455_000 },
  autoPassThreshold: 20_000,
  decisionNote: null,
  decidedBy: null,
  decidedAt: null,
  createdAt: '2026-12-20T03:00:00.000Z',
  ...over,
});

/** The PENDING list answers `pending`; the HELD list answers nothing. */
function serve(pending: unknown[]) {
  get.mockImplementation(async (url: string) => (String(url).includes('PENDING') ? pending : []));
}

beforeEach(() => get.mockReset());

describe('dashboard approvals: the subject of each item', () => {
  it('shows the label in words and never the raw reference', async () => {
    serve([item({})]);
    const { container } = render(<ApprovalsPage />);
    await screen.findByText('Selisih kas shift Budi Fiktif');
    expect(container.textContent).toContain('dashA.approvals.subject:{"label":"Shift kasir · 20 Des 2026"}');
    expect(container.textContent).not.toContain('shift:');
    expect(container.textContent).not.toContain('3f2a9c1e');
  });

  it('shows no subject when the server sent no words', async () => {
    serve([item({ subjectLabel: null })]);
    const { container } = render(<ApprovalsPage />);
    await screen.findByText('Selisih kas shift Budi Fiktif');
    expect(container.textContent).not.toContain('dashA.approvals.subject');
    expect(container.textContent).not.toContain('3f2a9c1e');
  });

  it('shows no subject for an older server that sends no subjectLabel field at all', async () => {
    const older: Record<string, unknown> = item({});
    delete older.subjectLabel;
    serve([older]);
    const { container } = render(<ApprovalsPage />);
    await screen.findByText('Selisih kas shift Budi Fiktif');
    expect(container.textContent).not.toContain('3f2a9c1e');
  });
});
