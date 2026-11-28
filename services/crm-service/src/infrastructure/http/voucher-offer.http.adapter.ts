import { Injectable, ServiceUnavailableException } from '@nestjs/common';

import { VoucherOfferPort } from '../../application/ports/voucher-offer.port';
import { CrmConfigService } from '../../config/crm-config.service';
import { VoucherOffer } from '../../domain/wa-offer';

/** promo-service `GET /vouchers/internal/offer/:code` under the shared internal key. 404 = no such code; anything else wrong throws. */
@Injectable()
export class VoucherOfferHttpAdapter implements VoucherOfferPort {
  private static readonly TIMEOUT_MS = 5000;

  constructor(private readonly config: CrmConfigService) {}

  async byCode(code: string): Promise<VoucherOffer | null> {
    const base = this.config.promoServiceUrl;
    const key = this.config.internalServiceKey;
    if (!base || !key) throw new ServiceUnavailableException('Layanan voucher belum disiapkan.');
    let res: Response;
    try {
      res = await fetch(`${base}/api/v1/vouchers/internal/offer/${encodeURIComponent(code)}`, {
        headers: { 'x-internal-key': key },
        signal: AbortSignal.timeout(VoucherOfferHttpAdapter.TIMEOUT_MS),
      });
    } catch {
      throw new ServiceUnavailableException('Voucher tidak bisa dibaca; coba lagi sebentar.');
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new ServiceUnavailableException('Voucher tidak bisa dibaca; coba lagi sebentar.');
    const b = (await res.json()) as Record<string, unknown>;
    const date = (v: unknown): Date | null => (typeof v === 'string' ? new Date(v) : null);
    return {
      id: String(b.id),
      code: String(b.code),
      discountType: String(b.discountType),
      value: Number(b.value),
      minSpend: Number(b.minSpend),
      maxDiscount: typeof b.maxDiscount === 'number' ? b.maxDiscount : null,
      validFrom: date(b.validFrom),
      validUntil: date(b.validUntil),
      depotId: typeof b.depotId === 'string' ? b.depotId : null,
      audience: String(b.audience),
      active: b.active === true,
      exhausted: b.exhausted === true,
    };
  }
}
