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
    const b = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    // Fails closed on a reply that is not the shape promised: a garbled voucher must never read as a valid offer.
    const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
    const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
    const date = (v: unknown): Date | null | undefined => {
      if (v === null || v === undefined) return null;
      const d = typeof v === 'string' ? new Date(v) : undefined;
      return d && !Number.isNaN(d.getTime()) ? d : undefined;
    };
    const validFrom = date(b?.validFrom);
    const validUntil = date(b?.validUntil);
    if (
      !b ||
      !str(b.id) ||
      !str(b.code) ||
      !str(b.discountType) ||
      !num(b.value) ||
      !num(b.minSpend) ||
      !str(b.audience) ||
      typeof b.active !== 'boolean' ||
      typeof b.exhausted !== 'boolean' ||
      (b.maxDiscount !== null && b.maxDiscount !== undefined && !num(b.maxDiscount)) ||
      validFrom === undefined ||
      validUntil === undefined
    ) {
      throw new ServiceUnavailableException('Voucher tidak bisa dibaca; coba lagi sebentar.');
    }
    return {
      id: b.id,
      code: b.code,
      discountType: b.discountType,
      value: b.value,
      minSpend: b.minSpend,
      maxDiscount: typeof b.maxDiscount === 'number' ? b.maxDiscount : null,
      validFrom,
      validUntil,
      depotId: typeof b.depotId === 'string' ? b.depotId : null,
      audience: b.audience,
      active: b.active,
      exhausted: b.exhausted,
    };
  }
}
