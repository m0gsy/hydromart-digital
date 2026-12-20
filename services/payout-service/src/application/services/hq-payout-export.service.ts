import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import {
  AccountNameResolver,
  AuditEvent,
  BUSINESS_TIME_ZONE,
  recordAuditEvent,
} from '@hydromart/platform';

import { PAYOUT_TOKENS } from '../tokens';
import { accountNamesOf } from '../account-names';
import { PayoutBankAccountService } from './bank-account.service';
import { CourierPayoutService } from './courier-payout.service';
import { PayoutService } from './payout.service';

/**
 * The file finance works the transfers from, in words: Indonesian headers, a name for the
 * recipient, the kind of payee as a phrase, and the time on the WIB clock. The reference,
 * amount and bank columns are unchanged, and so is the row order.
 */
const HEADERS = ['Referensi', 'Jenis', 'Penerima', 'Jumlah', 'Dibuat', 'Bank', 'Nomor rekening', 'Atas nama'];
const UNVERIFIED = 'BELUM TERVERIFIKASI';
const UNNAMED = 'Tanpa nama';
const JENIS = { OWNER: 'Pemilik waralaba', COURIER: 'Kurir' } as const;

const WIB_DATE = new Intl.DateTimeFormat('id-ID', {
  timeZone: BUSINESS_TIME_ZONE,
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});
const WIB_CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: BUSINESS_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** An instant on the WIB clock, "20 Desember 2026 08:03". The column holds UTC: an ISO string reads seven hours early. */
function wibText(at: Date): string {
  return `${WIB_DATE.format(at)} ${WIB_CLOCK.format(at)}`;
}

/** RFC 4180 quoting; text starting with a formula character gets a leading apostrophe (HR-22/AAS-07 rule). */
function cell(value: string | number): string {
  const text = String(value);
  const safe = typeof value === 'string' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/**
 * PPA-15 — the transfer worklist for finance.
 *
 * The processing queue shows only a MASKED destination, so whoever pays has to open each
 * verified account by hand. This joins every PROCESSING withdrawal (owners and couriers) to
 * the account HQ verified, in one file. An account that is not VERIFIED is never written out:
 * the row says so and finance sends nothing there. Reading full account numbers is a
 * privileged read, so every export leaves an audit entry naming the reader.
 */
@Injectable()
export class HqPayoutExportService {
  private static readonly logger = new Logger(HqPayoutExportService.name);

  constructor(
    private readonly payout: PayoutService,
    private readonly courierPayout: CourierPayoutService,
    private readonly bankAccounts: PayoutBankAccountService,
    // Names the recipient. Optional and fail-soft: no name from auth-service, the account holder
    // (or words) takes its place, never the id.
    @Optional()
    @Inject(PAYOUT_TOKENS.AccountNames)
    private readonly accountNames?: AccountNameResolver,
  ) {}

  async processingCsv(actorId: string): Promise<string> {
    const [owners, couriers] = await Promise.all([
      this.payout.listProcessingWithdrawals(),
      this.courierPayout.listProcessingWithdrawals(),
    ]);
    const queue = [
      ...owners.map((w) => ({ w, jenis: 'OWNER' as const, subjectId: w.franchiseOwnerId })),
      ...couriers.map((w) => ({ w, jenis: 'COURIER' as const, subjectId: w.courierId })),
    ].sort((a, b) => a.w.createdAt.getTime() - b.w.createdAt.getTime());

    const names = await accountNamesOf(
      this.accountNames,
      queue.map((q) => q.subjectId),
    );
    const lines: string[] = [HEADERS.join(',')];
    for (const { w, jenis, subjectId } of queue) {
      const account = await this.bankAccounts.mine(subjectId);
      const verified = account?.status === 'VERIFIED' ? account : null;
      lines.push(
        [
          w.reference,
          JENIS[jenis],
          // The account's own name, else the holder of the verified account, else words.
          names.get(subjectId) || verified?.accountHolder || UNNAMED,
          w.amount,
          wibText(w.createdAt),
          verified ? verified.bankName : UNVERIFIED,
          verified ? verified.accountNumber : '',
          verified ? verified.accountHolder : '',
        ]
          .map(cell)
          .join(','),
      );
    }
    await this.audit({
      action: 'payout.hq.export-processing',
      actorId,
      target: `${queue.length} penarikan`,
      metadata: { rows: queue.length },
    });
    return lines.join('\r\n');
  }

  /** Fail-open like every other audit call; a spy point for tests. */
  protected audit(event: AuditEvent): Promise<void> {
    return recordAuditEvent(
      {
        authServiceUrl: process.env.AUTH_SERVICE_URL ?? '',
        internalServiceKey: process.env.INTERNAL_SERVICE_KEY ?? '',
      },
      event,
      HqPayoutExportService.logger,
    );
  }
}
