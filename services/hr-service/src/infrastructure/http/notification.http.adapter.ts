import { Injectable, Logger } from '@nestjs/common';

import { NotificationPort } from '../../application/ports/notification.port';
import { HrConfigService } from '../../config/hr-config.service';

/** What crm-service accepts as a phone: digits with an optional leading +, 8 to 15 of them. */
const CRM_PHONE = /^\+?[0-9]{8,15}$/;
/** A number crm-service accepts that nobody owns: only ever filed on a row that is never dialled. */
const NO_PHONE = '+620000000000';

/**
 * A decision row names a depot and no recipient, so its phone is never dialled; crm-service only insists on a
 * well-formed one. An employee's phone is typed by hand ("0812-3456-7890", or "-" once their record is scrubbed),
 * and a row crm-service rejects is a request nobody who may decide it is told about. So it is cleaned up, and
 * replaced when nothing usable is left.
 */
export function decisionPhone(phone: string): string {
  const plain = phone.replace(/[\s().-]/g, '');
  return CRM_PHONE.test(plain) ? plain : NO_PHONE;
}

/**
 * Sends an HR notification through crm-service's system-to-system endpoint, authenticated
 * by the shared INTERNAL_SERVICE_KEY (HR triggers have no user token to forward — a leave
 * approval fires from the approver's request, not the recipient's).
 *
 * Fails OPEN: a missing URL or key disables it, and any error (crm down, non-2xx, timeout)
 * logs and returns. A leave approval must not fail because a WhatsApp message did.
 */
@Injectable()
export class NotificationHttpAdapter implements NotificationPort {
  private static readonly TIMEOUT_MS = 5000;
  private readonly logger = new Logger(NotificationHttpAdapter.name);

  constructor(private readonly config: HrConfigService) {}

  async notify(
    event: string,
    phone: string,
    vars: Record<string, string>,
    subjectId: string | null,
    depotId?: string | null,
    dedupeKey?: string,
  ): Promise<void> {
    const { url, internalKey } = this.config.crmService;
    if (!url || !internalKey) {
      this.logger.warn(`CRM_SERVICE_URL/INTERNAL_SERVICE_KEY unset; skipped ${event}`);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), NotificationHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(`${url}/api/v1/notifications/internal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalKey },
        // crm names the recipient field `customerId`; for HR it carries the employee's
        // auth account id, which is the same auth subject crm resolves against. A decision names
        // its depot instead and has no recipient (see NotificationPort).
        body: JSON.stringify({
          event,
          phone: subjectId ? phone : decisionPhone(phone),
          vars,
          ...(subjectId ? { customerId: subjectId } : {}),
          ...(depotId ? { depotId } : {}),
          ...(dedupeKey ? { dedupeKey } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`crm-service responded ${res.status}`);
    } catch (error) {
      this.logger.warn(`${event} notification skipped: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }
}
