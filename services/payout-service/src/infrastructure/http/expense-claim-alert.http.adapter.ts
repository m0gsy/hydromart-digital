import { Injectable, Logger } from '@nestjs/common';

import {
  ExpenseClaimAlert,
  ExpenseClaimAlertPort,
  ExpenseClaimDecision,
} from '../../application/ports/expense-claim-alert.port';
import { PayoutConfigService } from '../../config/payout-config.service';

const idr = (n: number): string => `Rp ${Math.round(n).toLocaleString('id-ID')}`;

/** The words a reviewer reads, not the enum (CA-2-49 made the same fix on the screen). */
const CATEGORY_WORDS: Record<string, string> = {
  FUEL: 'BBM',
  PARKING_TOLL: 'parkir/tol',
  VEHICLE_REPAIR: 'perbaikan kendaraan',
  OTHER: 'lainnya',
};

const words = (claim: { claimId: string; amount: number; category: string }): Record<string, string> => ({
  claimId: claim.claimId,
  amount: idr(claim.amount),
  category: CATEGORY_WORDS[claim.category] ?? claim.category.toLowerCase(),
});

@Injectable()
export class ExpenseClaimAlertHttpAdapter implements ExpenseClaimAlertPort {
  private static readonly TIMEOUT_MS = 5000;
  private readonly logger = new Logger(ExpenseClaimAlertHttpAdapter.name);

  constructor(private readonly config: PayoutConfigService) {}

  submitted(alert: ExpenseClaimAlert): Promise<void> {
    return this.post(alert.claimId, {
      event: 'EXPENSE_CLAIM_SUBMITTED',
      ...(alert.depotId ? { depotId: alert.depotId } : {}),
      vars: { ...words(alert), ...(alert.aboveAssistant ? { aboveAssistant: 'true' } : {}) },
    });
  }

  decided(decision: ExpenseClaimDecision): Promise<void> {
    return this.post(decision.claimId, {
      event: decision.approved ? 'EXPENSE_CLAIM_APPROVED' : 'EXPENSE_CLAIM_REJECTED',
      customerId: decision.courierId,
      vars: { ...words(decision), reason: decision.reason?.trim() || '-' },
    });
  }

  /** `opsAlertPhone` fills the row's phone column; the push goes to the account or the depot. */
  private async post(claimId: string, notice: Record<string, unknown>): Promise<void> {
    const { crmServiceUrl, internalServiceKey, opsAlertPhone } = this.config;
    if (!crmServiceUrl || !internalServiceKey || !opsAlertPhone) {
      this.logger.debug('Expense-claim alert skipped (alerting disabled)');
      return;
    }
    try {
      const res = await fetch(`${crmServiceUrl}/api/v1/notifications/internal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': internalServiceKey },
        body: JSON.stringify({ phone: opsAlertPhone, ...notice }),
        signal: AbortSignal.timeout(ExpenseClaimAlertHttpAdapter.TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`crm-service responded ${res.status}`);
    } catch (e) {
      this.logger.warn(`Expense-claim alert for ${claimId} skipped: ${(e as Error).message}`);
    }
  }
}
