import { Injectable, Logger } from '@nestjs/common';

import { DepotConfigService } from '../../config/depot-config.service';
import { ClosedNotice, ClosingNotifierPort } from '../../application/ports/closing-notifier.port';

/**
 * POSTs the closing report's notices to crm-service's internal route (x-internal-key). Fails OPEN:
 * a blank crm URL / key, a timeout or a non-2xx logs and answers false; a close is never rolled back.
 */
@Injectable()
export class ClosingNotifierHttpAdapter implements ClosingNotifierPort {
  private static readonly TIMEOUT_MS = 30_000; // crm files every recipient before it answers
  private readonly logger = new Logger(ClosingNotifierHttpAdapter.name);

  constructor(private readonly config: DepotConfigService) {}

  closed(notice: ClosedNotice): Promise<boolean> {
    return this.post({ kind: 'CLOSED', ...notice });
  }

  notClosed(date: string, depots: readonly { depotId: string; depotName: string }[]): Promise<boolean> {
    return this.post({ kind: 'NOT_CLOSED', date, depots });
  }

  private async post(notice: { kind: string; [field: string]: unknown }): Promise<boolean> {
    const { internalServiceKey, crmServiceUrl } = this.config;
    if (!crmServiceUrl || !internalServiceKey) {
      this.logger.warn(`Closing notice (${notice.kind}) skipped: crm not configured`);
      return false;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ClosingNotifierHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(`${crmServiceUrl}/api/v1/notifications/internal/closing-notice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: JSON.stringify(notice),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`crm-service responded ${res.status}`);
      return true;
    } catch (error) {
      this.logger.warn(`Closing notice (${notice.kind}) not sent: ${(error as Error).message}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
