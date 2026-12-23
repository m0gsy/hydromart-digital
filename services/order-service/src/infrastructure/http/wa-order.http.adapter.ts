import { Injectable } from '@nestjs/common';

import type { WaPaymentMethod } from '../../application/ports/order.repository';
import type { WaConsentPort, WaPaymentPort } from '../../application/ports/wa-order.port';
import { OrderConfigService } from '../../config/order-config.service';
import { postInternal } from './outreach-lookups.http.adapter';

/** payment-service `payments/internal/for-wa-order`, over the internal key. */
@Injectable()
export class WaPaymentHttpAdapter implements WaPaymentPort {
  constructor(private readonly config: OrderConfigService) {}

  async ensure(orderId: string, method: WaPaymentMethod): Promise<{ method: string; status: string }> {
    const body = (await postInternal(
      this.config.paymentServiceUrl,
      this.config.internalServiceKey,
      '/api/v1/payments/internal/for-wa-order',
      { orderId, method },
      'payment-service',
    )) as { method?: unknown; status?: unknown } | null;
    if (typeof body?.method !== 'string' || typeof body.status !== 'string') {
      throw new Error('payment-service answered for-wa-order without a method and status');
    }
    return { method: body.method, status: body.status };
  }
}

/** crm-service `whatsapp/internal/order-consent*` and auth-service `customers/:id/whatsapp-consent`. */
@Injectable()
export class WaConsentHttpAdapter implements WaConsentPort {
  constructor(private readonly config: OrderConfigService) {}

  async preview(phone: string): Promise<{ text: string; stopped: boolean }> {
    const body = (await postInternal(
      this.config.crmServiceUrl,
      this.config.internalServiceKey,
      '/api/v1/whatsapp/internal/order-consent-preview',
      { phone },
      'crm-service',
    )) as { text?: unknown; stopped?: unknown } | null;
    if (typeof body?.text !== 'string' || body.text.length === 0) {
      throw new Error('crm-service answered order-consent-preview without a text');
    }
    return { text: body.text, stopped: body.stopped === true };
  }

  async recordUtility(input: { customerId: string; phone: string; orderId: string }): Promise<'RECORDED' | 'STOPPED'> {
    const body = (await postInternal(
      this.config.crmServiceUrl,
      this.config.internalServiceKey,
      '/api/v1/whatsapp/internal/order-consent',
      input,
      'crm-service',
    )) as { result?: unknown } | null;
    if (body?.result === 'RECORDED' || body?.result === 'STOPPED') return body.result;
    throw new Error('crm-service answered order-consent without a result');
  }

  async recordTerms(customerId: string): Promise<void> {
    await postInternal(
      this.config.authServiceUrl,
      this.config.internalServiceKey,
      `/api/v1/auth/internal/customers/${encodeURIComponent(customerId)}/whatsapp-consent`,
      {},
      'auth-service',
    );
  }
}
