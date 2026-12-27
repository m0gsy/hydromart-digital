import { ExecutionContext } from '@nestjs/common';
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import { firstValueFrom, of } from 'rxjs';

import { StoragePort } from '../../src/application/ports/storage.port';
import { PaymentController } from '../../src/modules/payment.controller';
import { ProofLinkInterceptor } from '../../src/modules/proof-link.interceptor';

// F-001: the stored receipt address is permanent, so no response may carry it.
describe('ProofLinkInterceptor', () => {
  const signedUrl = jest.fn(async (key: string, ttl: number) => `https://signed/${key}?ttl=${ttl}`);
  const interceptor = new ProofLinkInterceptor({ signedUrl } as unknown as StoragePort);
  const run = (body: unknown) =>
    firstValueFrom(interceptor.intercept({} as ExecutionContext, { handle: () => of(body) }));

  const stored = { id: 'p1', amount: 9000, proofUrl: 'https://cdn/b/payment-proof/a.png' };
  const signed = { ...stored, proofUrl: 'https://signed/payment-proof/a.png?ttl=900' };
  const none = { id: 'p2', amount: 5000, proofUrl: null };

  beforeEach(() => signedUrl.mockClear());

  it('covers every route of the payments controller', () => {
    expect(Reflect.getMetadata(INTERCEPTORS_METADATA, PaymentController)).toContain(
      ProofLinkInterceptor,
    );
  });

  it('signs a single row, an array and a page, and leaves the stored row alone', async () => {
    await expect(run(stored)).resolves.toEqual(signed);
    await expect(run([stored, none])).resolves.toEqual([signed, none]);
    await expect(run({ items: [none, stored], total: 2, page: 1 })).resolves.toEqual({
      items: [none, signed],
      total: 2,
      page: 1,
    });
    expect(stored.proofUrl).toBe('https://cdn/b/payment-proof/a.png');
  });

  it('passes through anything without a stored receipt', async () => {
    for (const body of [null, undefined, 'ok', 7, none, { purged: 4 }, { proofUrl: 'typed-by-hand' }]) {
      await expect(run(body)).resolves.toEqual(body);
    }
    expect(signedUrl).not.toHaveBeenCalled();
  });
});
