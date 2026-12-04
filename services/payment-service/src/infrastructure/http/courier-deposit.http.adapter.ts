import { Injectable } from '@nestjs/common';

import {
  CourierDepositPort,
  CourierDepositStatus,
} from '../../application/ports/courier-deposit.port';
import { PaymentConfigService } from '../../config/payment-config.service';

const STATUSES: readonly CourierDepositStatus[] = ['DEPOSITED', 'AWAITING_DEPOSIT', 'NONE'];

/** Asks delivery-service's internal route (x-internal-key). Fails CLOSED; blank URL/key = NONE. */
@Injectable()
export class CourierDepositHttpAdapter implements CourierDepositPort {
  private static readonly TIMEOUT_MS = 5000;

  constructor(private readonly config: PaymentConfigService) {}

  async statusFor(orderId: string): Promise<CourierDepositStatus> {
    const { deliveryServiceUrl, internalServiceKey } = this.config;
    if (!deliveryServiceUrl || !internalServiceKey) return 'NONE';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CourierDepositHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(
        `${deliveryServiceUrl}/api/v1/settlements/internal/courier-deposit/${encodeURIComponent(orderId)}`,
        { headers: { 'x-internal-key': internalServiceKey }, signal: controller.signal },
      );
      if (!res.ok) throw new Error(`delivery-service responded ${res.status}`);
      const body = (await res.json()) as { status?: string };
      const status = STATUSES.find((s) => s === body.status);
      if (!status) throw new Error('delivery-service returned an unknown deposit status');
      return status;
    } finally {
      clearTimeout(timer);
    }
  }
}
