// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The sections under the hero used to appear one by one as their feeds landed, each pushing the
 * rest of the page down (layout shift 0.53 on a desktop). They now appear together, and a feed
 * that never answers may hold the others back for three seconds at most.
 */
const { getCached } = vi.hoisted(() => ({ getCached: vi.fn() }));

vi.mock('@/lib/api', () => ({ api: { getCached }, ApiError: class ApiError extends Error {} }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ customer: null }) }));
vi.mock('@/lib/location-context', () => ({ useLocation: () => ({ location: null }) }));
vi.mock('@/lib/locale-context', () => ({ useT: () => ({ t: (k: string) => k }) }));
vi.mock('@/components/hero', () => ({ Hero: () => <p>hero</p> }));
vi.mock('@/components/promo-carousel', () => ({ PromoCarousel: () => null }));
vi.mock('@/components/category-grid', () => ({ CategoryGrid: () => <p>categories</p> }));
vi.mock('@/components/nearby-depots', () => ({ NearbyDepots: () => null }));
vi.mock('@/components/loyalty-highlight', () => ({ LoyaltyHighlight: () => null }));
vi.mock('@/components/active-order-card', () => ({ ActiveOrderCard: () => null }));
vi.mock('@/components/product-rec-rail', () => ({ ProductRecRail: () => null }));

import HomePage from '@/app/page';

const hidden = (text: string) => screen.getByText(text).closest('.invisible') !== null;

beforeEach(() => {
  vi.useFakeTimers();
  getCached.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('home sections', () => {
  it('stay hidden until every feed has answered, a failed one included', async () => {
    let answer: (v: unknown) => void = () => {};
    getCached.mockImplementation((path: string) => {
      if (path.includes('/categories')) return new Promise((resolve) => (answer = resolve));
      if (path.includes('/tiers')) return Promise.reject(new Error('503'));
      return Promise.resolve([]);
    });
    render(<HomePage />);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(hidden('hero')).toBe(false);
    expect(hidden('categories')).toBe(true);

    await act(async () => {
      answer([]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hidden('categories')).toBe(false);
  });

  it('appear after three seconds when a feed never answers', async () => {
    getCached.mockImplementation((path: string) =>
      path.includes('/promotions') ? new Promise(() => {}) : Promise.resolve([]),
    );
    render(<HomePage />);
    await act(() => vi.advanceTimersByTimeAsync(2900));
    expect(hidden('categories')).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(hidden('categories')).toBe(false);
  });
});
