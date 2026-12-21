import { Injectable, Logger } from '@nestjs/common';
import { maskPhone } from '@hydromart/platform';

import { CustomerNotificationPort } from '../../application/ports/customer-notification.port';
import { AuthConfigService } from '../../config/auth-config.service';

/**
 * Sends the registration welcome via crm-service's system-to-system notification
 * endpoint, authenticated by the shared INTERNAL_SERVICE_KEY (crm owns the message
 * copy + WhatsApp delivery). Fails OPEN: a blank CRM URL/key disables it, and any
 * error is swallowed — registration must never fail because a welcome couldn't send.
 */
@Injectable()
export class CustomerNotificationHttpAdapter implements CustomerNotificationPort {
  private readonly logger = new Logger(CustomerNotificationHttpAdapter.name);

  constructor(private readonly config: AuthConfigService) {}

  async sendWelcome(phone: string, name: string, customerId: string): Promise<void> {
    await this.send('CUSTOMER_REGISTERED', phone, { name }, customerId);
  }

  /**
   * K1.4. Goes to the number that has just stopped being the login identity — the only
   * warning a stolen phone change produces.
   */
  async sendPhoneChanged(
    oldPhone: string,
    newPhoneMasked: string,
    name: string,
    customerId: string,
  ): Promise<void> {
    await this.send('PHONE_CHANGED', oldPhone, { name, newPhone: newPhoneMasked }, customerId);
  }

  private async send(
    event: string,
    phone: string,
    vars: Record<string, string>,
    customerId: string,
  ): Promise<void> {
    const { crmUrl, internalKey } = this.config.customerNotifications;
    if (!crmUrl || !internalKey) {
      return; // feature disabled in this environment
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const response = await fetch(`${crmUrl}/api/v1/notifications/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-key': internalKey },
        body: JSON.stringify({ event, phone, vars, customerId }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));

      if (!response.ok) {
        this.logger.warn(
          `${event} notification rejected (${response.status}) for ${maskPhone(phone)}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `${event} notification failed for ${maskPhone(phone)}: ${(error as Error).message}`,
      );
    }
  }
}
