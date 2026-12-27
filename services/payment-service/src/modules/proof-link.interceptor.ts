import { CallHandler, ExecutionContext, Inject, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, mergeMap } from 'rxjs';

import { StoragePort } from '../application/ports/storage.port';
import { PAYMENT_TOKENS } from '../application/tokens';
import { proofKeyFromUrl } from '../domain/payment-proof';

/** Long enough to look at the receipt, short enough not to outlive the screen. */
export const PROOF_LINK_TTL_SECONDS = 15 * 60;

/**
 * F-001: a stored `proofUrl` never leaves this service; every payment row goes out with a link
 * that expires. Here and not in the handlers, because fifteen of them answer with a payment and
 * the next one would forget. Rows come out bare, in an array, or in a page's `items`.
 *
 * A value with no `payment-proof/` key was not written by the storage adapter: it goes out as is.
 */
@Injectable()
export class ProofLinkInterceptor implements NestInterceptor {
  constructor(@Inject(PAYMENT_TOKENS.Storage) private readonly storage: StoragePort) {}

  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(mergeMap((body) => this.sign(body)));
  }

  private async sign(body: unknown): Promise<unknown> {
    if (Array.isArray(body)) return Promise.all(body.map((row) => this.sign(row)));
    if (!body || typeof body !== 'object') return body;
    const { items, proofUrl } = body as { items?: unknown; proofUrl?: unknown };
    if (Array.isArray(items)) return { ...body, items: await this.sign(items) };
    const key = typeof proofUrl === 'string' ? proofKeyFromUrl(proofUrl) : null;
    if (!key) return body;
    return { ...body, proofUrl: await this.storage.signedUrl(key, PROOF_LINK_TTL_SECONDS) };
  }
}
