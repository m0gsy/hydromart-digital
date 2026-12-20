// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * A card's "view data" table and its downloads are one table: the depot's name where the API
 * sent its id, Ya/Tidak for a flag, no UUID anywhere. The words come through the card's own `t`.
 */
const { downloadCsv } = vi.hoisted(() => ({ downloadCsv: vi.fn() }));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ customer: { id: 'u1', role: 'MANAGER' }, ready: true }),
}));
vi.mock('@/lib/locale-context', () => ({
  useT: () => ({ t: (k: string) => k, locale: 'id' }),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/insight',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock('@/lib/csv', async (original) => ({
  ...(await original<typeof import('@/lib/csv')>()),
  downloadCsv,
}));

import { InsightDepotNames } from '@/components/insight/context';
import { WidgetCard } from '@/components/insight/widget-card';

const DEPOT = '3f2a9c1e-0000-4000-8000-00000000000a';
const READY = {
  data: [{ id: DEPOT, depotId: DEPOT, customerId: 'c-1', active: true, orderCount: 4 }],
  error: null,
  loading: false,
  forbidden: false,
  reload: vi.fn(),
};

function renderCard() {
  return render(
    <InsightDepotNames.Provider value={{ [DEPOT]: 'Depot Satu' }}>
      <WidgetCard title="Depot" source={READY as never}>
        {() => <p>body</p>}
      </WidgetCard>
    </InsightDepotNames.Provider>,
  );
}

afterEach(() => vi.clearAllMocks());

describe('a card’s data table', () => {
  it('names the depot, says yes or no, and shows no id', () => {
    const { container } = renderCard();
    fireEvent.click(screen.getByLabelText('insight.menu.label'));
    fireEvent.click(screen.getByText('insight.menu.viewData'));
    expect(screen.getByText('Depot Satu')).toBeTruthy();
    // The identity `t` of this test answers every sheet key with the key itself ("no word"),
    // so the yes/no words are the keys; what matters is that they are not "true".
    expect(screen.getByText('insight.sheet.yes')).toBeTruthy();
    expect(container.textContent).not.toContain(DEPOT);
    expect(container.textContent).not.toContain('c-1');
  });

  it('downloads the same table as CSV', () => {
    renderCard();
    fireEvent.click(screen.getByLabelText('insight.menu.label'));
    fireEvent.click(screen.getByText('insight.menu.csv'));
    expect(downloadCsv).toHaveBeenCalledTimes(1);
    const text = String(downloadCsv.mock.calls[0]?.[1]);
    expect(text).toContain('Depot Satu');
    expect(text).not.toContain(DEPOT);
  });
});
