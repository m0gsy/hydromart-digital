// @vitest-environment jsdom
//
// The policy-change queue printed the requester's account id, the retention policy's id and the
// request body as raw JSON. It reads a name, the policy's name and "field: value" lines.
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { get, post: vi.fn() },
  ApiError: class extends Error {},
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ customer: { id: 'me' } }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/hq/policy-changes',
  useSearchParams: () => new URLSearchParams(),
}));

import { LocaleProvider } from '@/lib/locale-context';
import HqPolicyChangesPage from '@/app/hq/policy-changes/page';

const REQUESTER_ID = 'dddddddd-4444-4444-8444-444444444444';
const POLICY_ID = '11111111-0000-4000-a000-000000000002';

const change = (over: Record<string, unknown>) => ({
  id: 'c1',
  kind: 'SECURITY_POLICY',
  targetId: null,
  targetName: null,
  payload: { idleTimeoutMinutes: 60, require2fa: true, ipAllowlist: ['10.0.0.0/8', '192.168.0.0/16'] },
  status: 'PENDING',
  requestedBy: REQUESTER_ID,
  requestedByName: 'Budi Fiktif',
  requestedAt: '2026-12-20T01:00:00.000Z',
  decidedBy: null,
  decisionNote: null,
  ...over,
});

beforeEach(() => get.mockReset());
afterEach(() => vi.clearAllMocks());

describe('/hq/policy-changes reads in words', () => {
  it('names the requester and shows the body as "field: value" lines, not JSON', async () => {
    get.mockResolvedValue([change({})]);
    render(<HqPolicyChangesPage />, { wrapper: LocaleProvider });

    expect(await screen.findByText(/Diajukan oleh: Budi Fiktif/)).toBeTruthy();
    expect(screen.queryByText(new RegExp(REQUESTER_ID))).toBeNull();
    expect(screen.getByText(/Batas idle akun kantor pusat/)).toBeTruthy();
    expect(screen.getByText('60')).toBeTruthy();
    // A yes/no and a list, as words.
    expect(screen.getByText('Ya')).toBeTruthy();
    expect(screen.getByText('10.0.0.0/8, 192.168.0.0/16')).toBeTruthy();
    expect(screen.queryByText(/idleTimeoutMinutes|require2fa|\{|\}/)).toBeNull();
  });

  it('says so in words when the requester could not be named', async () => {
    get.mockResolvedValue([change({ requestedByName: null })]);
    render(<HqPolicyChangesPage />, { wrapper: LocaleProvider });
    expect(await screen.findByText(/Diajukan oleh: Pengguna tidak dikenal/)).toBeTruthy();
    expect(screen.queryByText(new RegExp(REQUESTER_ID))).toBeNull();
  });

  it('names the retention policy, never its id', async () => {
    get.mockResolvedValue([
      change({
        kind: 'RETENTION_POLICY',
        targetId: POLICY_ID,
        targetName: 'audit_logs',
        payload: { windowLabel: '2 tahun', windowDays: 730, dataClass: 'OPERATIONAL' },
      }),
    ]);
    render(<HqPolicyChangesPage />, { wrapper: LocaleProvider });

    expect(await screen.findByText(/Masa simpan data - Log audit/)).toBeTruthy();
    expect(screen.queryByText(new RegExp(POLICY_ID))).toBeNull();
    expect(screen.getByText('Operasional')).toBeTruthy();
    expect(screen.getByText('730')).toBeTruthy();
  });

  it('prints a dataset the dictionary does not know as it came, and drops the target when there is none', async () => {
    get.mockResolvedValue([
      change({ id: 'c2', kind: 'RETENTION_POLICY', targetId: POLICY_ID, targetName: 'new_dataset', payload: {} }),
      change({ id: 'c3', kind: 'RETENTION_POLICY', targetId: POLICY_ID, targetName: null, payload: {} }),
    ]);
    render(<HqPolicyChangesPage />, { wrapper: LocaleProvider });

    expect(await screen.findByText(/Masa simpan data - new_dataset/)).toBeTruthy();
    // The policy is gone: no id, no dangling dash.
    expect(screen.getByText('Masa simpan data')).toBeTruthy();
    expect(screen.queryByText(new RegExp(POLICY_ID))).toBeNull();
  });

  it('reads the empty values and a field it has no word for', async () => {
    get.mockResolvedValue([
      change({
        payload: { ipAllowlist: [], windowLabel: null, brandNew: { a: 1 }, require2fa: false },
      }),
    ]);
    render(<HqPolicyChangesPage />, { wrapper: LocaleProvider });

    expect(await screen.findByText('Kosong')).toBeTruthy();
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.getByText('Tidak')).toBeTruthy();
    // An unknown field keeps its own name and a JSON value rather than disappearing.
    expect(screen.getByText('brandNew:')).toBeTruthy();
    expect(screen.getByText('{"a":1}')).toBeTruthy();
  });
});
