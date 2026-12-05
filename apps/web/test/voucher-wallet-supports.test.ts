import { describe, expect, it } from 'vitest';

import { endpoints } from '@/lib/endpoints';

describe('wallet endpoint', () => {
  it('always tells the server this client can render FREE_UNIT vouchers', () => {
    expect(endpoints.vouchers.me).toBe('/vouchers/api/v1/vouchers/me?supports=FREE_UNIT');
  });
});
