// @vitest-environment jsdom
//
// HD-24, PR-C. The WhatsApp promo screens: the draft form with its preview, the results panel, the "waiting for
// HQ" badge and the customer's promo switch. All of it hides while the server says promo is off.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, toast, confirm } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  toast: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock('@/lib/api', () => ({
  api: { get, post },
  ApiError: class ApiError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('@/components/confirm', () => ({ useConfirm: () => ({ confirm }) }));
const auth = vi.hoisted(() => ({ role: 'MARKETING' }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ customer: { id: 'me', role: auth.role } }) }));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({ t: (k: string, p?: Record<string, unknown>) => (p ? `${k}|${Object.values(p).join('|')}` : k) }),
  useWaStrings: () => true,
}));

import { WaAwaiting, WaPromoForm, WaResultsPanel, resetWaMarketingCache, useWaMarketing } from '@/components/campaigns/wa-promo';
import { WaOptInCard } from '@/components/wa-opt-in-card';
import { endpoints } from '@/lib/endpoints';

function serve(routes: Record<string, unknown>) {
  get.mockImplementation(async (path: string) => {
    for (const [suffix, body] of Object.entries(routes)) {
      if (path.includes(suffix)) {
        if (body instanceof Error) throw body;
        return body;
      }
    }
    throw new Error(`unexpected GET ${path}`);
  });
}

const preview = {
  eligible: 12,
  excluded: { NO_CONSENT: 3, STOPPED: 1, FREQUENCY: 2, NO_ACCOUNT: 0 },
  estimatedCostIdr: 6000,
  roomThisMonth: 500,
};

beforeEach(() => {
  for (const m of [get, post, toast, confirm]) m.mockReset();
  auth.role = 'MARKETING';
  resetWaMarketingCache();
});

function Probe() {
  return <span>{String(useWaMarketing())}</span>;
}

describe('useWaMarketing', () => {
  it('is true only when the status says marketing', async () => {
    serve({ '/whatsapp/status': { enabled: true, marketing: true } });
    render(<Probe />);
    expect(await screen.findByText('true')).toBeTruthy();
  });

  it('stays false while promo is off or the status cannot be read', async () => {
    serve({ '/whatsapp/status': { enabled: true, marketing: false } });
    const { unmount } = render(<Probe />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.getByText('false')).toBeTruthy();
    unmount();
    resetWaMarketingCache();
    serve({ '/whatsapp/status': new Error('404') });
    render(<Probe />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(screen.getByText('false')).toBeTruthy();
  });
});

describe('WaPromoForm', () => {
  it('a depot previews, sees the left-out reasons and cost, then submits a draft for HQ', async () => {
    serve({ '/vouchers': { items: [{ id: 'v1', code: 'HEMAT10' }] } });
    post.mockImplementation(async (path: string) => (path === endpoints.crm.previewWaCampaign ? preview : { id: 'c1' }));
    const created = vi.fn();
    render(<WaPromoForm depotId="d1" onCreated={created} />);

    await userEvent.click(screen.getByText('wa.mkt.preview'));
    expect(await screen.findByText('wa.mkt.eligible|12')).toBeTruthy();
    expect(post).toHaveBeenCalledWith(endpoints.crm.previewWaCampaign, { depotId: 'd1' }, true);
    expect(screen.getByTestId('wa-preview').textContent).toContain('wa.mkt.excludedNoConsent|3');
    expect(screen.getByTestId('wa-preview').textContent).toContain('wa.mkt.cost|');
    expect(screen.getByText('wa.mkt.room|500')).toBeTruthy();

    await userEvent.type(screen.getByLabelText('wa.mkt.nameLabel'), ' Promo Desember ');
    await userEvent.type(screen.getByLabelText('wa.mkt.voucherLabel'), 'hemat10');
    await userEvent.click(screen.getByText('wa.mkt.submitDepot'));
    await waitFor(() => expect(created).toHaveBeenCalled());
    expect(post).toHaveBeenLastCalledWith(
      endpoints.crm.createDepotWaCampaign,
      { name: 'Promo Desember', voucherCode: 'HEMAT10', depotId: 'd1' },
      true,
    );
    expect(await screen.findByText('wa.mkt.submittedDepot')).toBeTruthy();
    expect(screen.queryByTestId('wa-preview')).toBeNull();
  });

  it('HQ drafts for the whole network without a depot, and "no rate" shows when HQ has not entered one', async () => {
    serve({ '/vouchers': new Error('403') });
    post.mockImplementation(async (path: string) =>
      path === endpoints.crm.previewWaCampaign ? { ...preview, estimatedCostIdr: null } : { id: 'c2' },
    );
    render(<WaPromoForm onCreated={vi.fn()} />);
    await userEvent.click(screen.getByText('wa.mkt.preview'));
    expect(await screen.findByText('wa.mkt.noRate')).toBeTruthy();
    expect(post).toHaveBeenCalledWith(endpoints.crm.previewWaCampaign, {}, true);

    await userEvent.type(screen.getByLabelText('wa.mkt.nameLabel'), 'Jaringan');
    await userEvent.type(screen.getByLabelText('wa.mkt.voucherLabel'), 'A1');
    await userEvent.click(screen.getByText('wa.mkt.submitHq'));
    await waitFor(() =>
      expect(post).toHaveBeenLastCalledWith(endpoints.crm.createWaCampaign, { name: 'Jaringan', voucherCode: 'A1' }, true),
    );
    expect(await screen.findByText('wa.mkt.submittedHq')).toBeTruthy();
  });

  it('asks for a name and a code before anything is sent', async () => {
    serve({ '/vouchers': { items: [] } });
    render(<WaPromoForm depotId="d1" onCreated={vi.fn()} />);
    await userEvent.click(screen.getByText('wa.mkt.submitDepot'));
    expect(await screen.findByText('wa.mkt.needName')).toBeTruthy();
    await userEvent.type(screen.getByLabelText('wa.mkt.nameLabel'), 'x');
    await userEvent.click(screen.getByText('wa.mkt.submitDepot'));
    expect(await screen.findByText('wa.mkt.needVoucher')).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  });

  it('shows the server refusal, or a fallback when the failure is not an API error', async () => {
    serve({ '/vouchers': { items: [] } });
    const { ApiError } = await import('@/lib/api');
    post.mockRejectedValueOnce(new ApiError(422, 'Voucher tidak valid'));
    render(<WaPromoForm depotId="d1" onCreated={vi.fn()} />);
    await userEvent.type(screen.getByLabelText('wa.mkt.nameLabel'), 'x');
    await userEvent.type(screen.getByLabelText('wa.mkt.voucherLabel'), 'y');
    await userEvent.click(screen.getByText('wa.mkt.submitDepot'));
    expect(await screen.findByText('Voucher tidak valid')).toBeTruthy();
    post.mockRejectedValueOnce(new Error('boom'));
    await userEvent.click(screen.getByText('wa.mkt.preview'));
    expect(await screen.findByText('wa.mkt.previewError')).toBeTruthy();
  });
});

describe('WaAwaiting', () => {
  it('says the draft waits for HQ while promo is on, and shows nothing while it is off', async () => {
    serve({ '/whatsapp/status': { enabled: true, marketing: true } });
    const { unmount } = render(<WaAwaiting />);
    expect(await screen.findByText('wa.mkt.awaiting')).toBeTruthy();
    unmount();
    resetWaMarketingCache();
    serve({ '/whatsapp/status': { enabled: true, marketing: false } });
    const { container } = render(<WaAwaiting />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(container.textContent).toBe('');
  });
});

describe('WaResultsPanel', () => {
  const results = {
    queued: 1,
    sent: 10,
    delivered: 8,
    read: 5,
    failed: 1,
    failedCodes: { '131026': 1 },
    cancelled: 2,
    skipped: { NO_CONSENT: 3, SOMETHING_ELSE: 1 },
    stoppedAfter: 1,
    costIdr: 5000,
    ordersSince: { days: 3, customers: 4 },
  };

  it('HQ reads /wa-results: counts, skipped reasons, cost and the approximate orders', async () => {
    serve({ '/whatsapp/status': { marketing: true }, '/campaigns/c1/wa-results': results });
    render(<WaResultsPanel id="c1" />);
    expect(await screen.findByTestId('wa-results')).toBeTruthy();
    expect(get).toHaveBeenCalledWith(endpoints.crm.waResults('c1'), true);
    const text = screen.getByTestId('wa-results').textContent ?? '';
    expect(text).toContain('wa.mkt.skip.NO_CONSENT 3');
    expect(text).toContain('SOMETHING_ELSE 1');
    expect(text).toContain('wa.mkt.results.ordersSince|3|4');
  });

  it('a depot manager reads the own route; no rate and too soon are said plainly', async () => {
    auth.role = 'MANAGER';
    serve({ '/whatsapp/status': { marketing: true }, '/campaigns/mine/c1/wa-results': { ...results, skipped: {}, costIdr: null, ordersSince: null } });
    render(<WaResultsPanel id="c1" />);
    expect(await screen.findByText('wa.mkt.results.ordersTooSoon')).toBeTruthy();
    expect(get).toHaveBeenCalledWith(endpoints.crm.myWaResults('c1'), true);
    expect(screen.getByTestId('wa-results').textContent).toContain('wa.mkt.results.noRate');
  });

  it('asks for nothing while promo is off', async () => {
    serve({ '/whatsapp/status': { marketing: false } });
    const { container } = render(<WaResultsPanel id="c1" />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(container.textContent).toBe('');
    expect(get).not.toHaveBeenCalledWith(endpoints.crm.waResults('c1'), true);
  });

  it('says so when the results cannot be read', async () => {
    serve({ '/whatsapp/status': { marketing: true }, '/wa-results': new Error('500') });
    render(<WaResultsPanel id="c1" />);
    expect(await screen.findByText('wa.mkt.results.loadError')).toBeTruthy();
  });
});

describe('promo switch in the account card', () => {
  const me = (promo?: string, legalEntityName = 'PT Contoh') => ({ '/whatsapp/status': { enabled: true, marketing: true, legalEntityName }, '/whatsapp/me': { state: 'GRANTED', phone: '+62', promo } });

  it('is hidden while promo is off', async () => {
    serve({ '/whatsapp/status': { enabled: true, marketing: false }, '/whatsapp/me': { state: 'GRANTED', phone: '+62' } });
    render(<WaOptInCard />);
    await screen.findByText('wa.card.disconnect');
    expect(screen.queryByTestId('wa-promo-switch')).toBeNull();
  });

  it('turning on shows the promo text first, then records the grant', async () => {
    serve(me('NONE'));
    confirm.mockResolvedValue(true);
    post.mockResolvedValue({ promo: 'GRANTED' });
    render(<WaOptInCard />);
    await userEvent.click(await screen.findByText('wa.mkt.promo.turnOn'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'wa.consentPromo' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(endpoints.whatsapp.promo, { granted: true }, true));
    expect(toast).toHaveBeenCalledWith('wa.mkt.promo.onToast', 'success');
  });

  it('without a company name the switch stays disabled and says why', async () => {
    serve(me('NONE', ''));
    render(<WaOptInCard />);
    expect(await screen.findByText('wa.mkt.promo.noEntity')).toBeTruthy();
    expect((screen.getByText('wa.mkt.promo.turnOn') as HTMLButtonElement).closest('button')?.disabled).toBe(true);
  });

  it('a whitespace-only name counts as blank', async () => {
    serve(me('NONE', '   '));
    render(<WaOptInCard />);
    expect(await screen.findByText('wa.mkt.promo.noEntity')).toBeTruthy();
  });

  it('declining the text changes nothing', async () => {
    serve(me());
    confirm.mockResolvedValue(false);
    render(<WaOptInCard />);
    await userEvent.click(await screen.findByText('wa.mkt.promo.turnOn'));
    expect(post).not.toHaveBeenCalled();
  });

  it('turning off needs no confirmation and withdraws promo only; a failure says so', async () => {
    serve(me('GRANTED'));
    post.mockResolvedValueOnce({ promo: 'STOPPED' }).mockRejectedValueOnce(new Error('boom'));
    render(<WaOptInCard />);
    await userEvent.click(await screen.findByText('wa.mkt.promo.turnOff'));
    await waitFor(() => expect(post).toHaveBeenCalledWith(endpoints.whatsapp.promo, { granted: false }, true));
    expect(confirm).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('wa.mkt.promo.offToast', 'success');
    await userEvent.click(await screen.findByText('wa.mkt.promo.turnOff'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('wa.mkt.promo.error', 'error'));
  });
});
