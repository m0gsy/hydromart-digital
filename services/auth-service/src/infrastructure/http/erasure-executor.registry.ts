import { Provider } from '@nestjs/common';

import {
  ERASURE_EXECUTORS,
  ERASURE_EXEMPTIONS,
  ErasureExecutor,
  ErasureExemption,
} from '../../application/ports/erasure-executor.port';
import { AuthConfigService } from '../../config/auth-config.service';
import { CustomerRepository } from '../../application/ports/customer.repository';
import { StoragePort } from '../../application/ports/storage.port';
import { AUTH_TOKENS } from '../../application/tokens';
import { AvatarObjectErasure } from '../storage/avatar-object.erasure';
import { RemoteErasureExecutor } from './remote-erasure.executor';
import { UnenforcedErasure } from './unenforced-erasure.executor';

/**
 * Every place outside auth-service that holds the person who asked to be forgotten.
 *
 * The list is the contract. A dataset that is not here is reported UNENFORCED by
 * `DataSubjectService`, exactly as `purge-executor.registry.ts` does for retention — the
 * point is that a gap is NAMED rather than invisible. Adding a table that carries a
 * customer's name, phone or address to any service means adding a line here.
 *
 * Row counts are from `docs/AUDIT_L3.md` §4.2, measured on the live cluster 2026-08-25.
 */
export const REMOTE_DATASETS = [
  /*
   * customer-service is deliberately NOT here. `CustomerDataPort.anonymise()` has called it
   * since tahap 1 and is fail-closed and tested; listing it again would make one click send
   * two identical requests. What it was MISSING — `reseller_profiles`, read as personal data
   * by `exportFor()` in the same repository whose `anonymise()` never touched it — is fixed
   * inside that existing endpoint, not by a second one.
   */
  /*
   * crm.notifications (3.033 rows) + crm.campaign_recipients (17). Message history, per
   * phone number. Retention already deletes `notifications_messages` after 90 days; that
   * is a window, not an answer to "forget me today".
   */
  {
    dataset: 'crm.messages',
    envKey: 'CRM_SERVICE_URL',
    path: '/api/v1/notifications/internal/pdp-anonymise',
  },
  /*
   * delivery.deliveries.recipientPhone (153) and proofs_of_delivery.recipientName (76).
   * The proof has a 365-day retention window with a live executor, so it disappears
   * SOME DAY — the customer asked for today, and a window is not consent.
   */
  {
    dataset: 'delivery.recipients',
    envKey: 'DELIVERY_SERVICE_URL',
    path: '/api/v1/proofs/internal/pdp-anonymise',
  },
  /*
   * order.subscriptions.phone/recipientName (21). Not history: a standing instruction
   * that keeps placing orders. Erasure CANCELS the subscription and then scrubs its
   * address snapshot — leaving it active with an anonymised name would keep water going
   * to the same door under a blank name, which is worse than doing nothing.
   *
   * `order.orders` is NOT touched here. See EXEMPTIONS below.
   */
  {
    dataset: 'order.subscriptions',
    envKey: 'ORDER_SERVICE_URL',
    path: '/api/v1/subscriptions/internal/pdp-anonymise',
  },
  /*
   * LOY-10: the points ledger was outside this fan-out entirely — not erased, not exempted,
   * not named. The points themselves stay (a balance is money the business owes, and the
   * customer reads it in their own app); what goes is the sentence staff typed next to a
   * correction, which is where a name and a phone number end up inside a money record.
   */
  {
    dataset: 'loyalty.points_ledger',
    envKey: 'LOYALTY_SERVICE_URL',
    path: '/api/v1/loyalty/internal/pdp-anonymise',
  },
  /*
   * DPT-2: depot-service holds a complainant's name and the free text naming them in a
   * dispute, the callback number on an incident, and the customer name on a standing
   * subscription. It was reported UNENFORCED while the `customerId` column made its way to
   * the live database — which was honest, and is what made this executor possible now.
   */
  {
    dataset: 'depot.order_disputes',
    envKey: 'DEPOT_SERVICE_URL',
    path: '/api/v1/order-disputes/internal/pdp-anonymise',
  },
  /*
   * admin.support_tickets.customerPhone (14) plus the free text in ticket_messages —
   * a complaint queue answered by phoning whoever is on the row.
   */
  {
    dataset: 'admin.support_tickets',
    envKey: 'ADMIN_SERVICE_URL',
    path: '/api/v1/tickets/internal/pdp-anonymise',
  },
] as const;

/**
 * Datasets that hold this person and have no executor YET, each with what blocks it.
 *
 * Reported UNENFORCED, which is the whole point: a gap that is named is a gap somebody can
 * close, and a gap that is silent is the one the next audit re-discovers.
 */
const UNENFORCED_DATASETS: { dataset: string; reason: string }[] = [
  /*
   * Empty, and that is the news.
   *
   * `depot.order_disputes` sat here from the day the `customerId` column shipped, with the
   * reason written out: the column had to reach the live database before anything could
   * read it. DPT-2 is that follow-up release, so the dataset moved up into the executors
   * above. A gap that was named is a gap somebody can close; this is one being closed.
   */
];

/**
 * Written exemptions. An exemption is a DECISION, and a decision that is not written down
 * is indistinguishable from an oversight — which is exactly how these rows were reported
 * as a Kritis defect by one audit and as deliberate retention by another on the same day.
 */
export const ERASURE_EXEMPTION_LIST: ErasureExemption[] = [
  {
    dataset: 'order.orders',
    reason:
      'Riwayat pesanan, pembayaran dan catatan keuangan: kelas FINANCIAL, retensi 10 tahun ' +
      '(kewajiban perpajakan dan audit). Sudah dinyatakan di `notIncluded` pada payload ' +
      'ekspor dan di halaman /hapus-akun. Keputusan pemilik 2026-09-01: retensinya TETAP. ' +
      'Diukur 2026-08-25: 813 baris memegang phone/recipientName/driverPhone.',
  },
  {
    /*
     * PYO-7: payout was outside the erasure path entirely — not erased, not exempted, not
     * named. It holds a franchise owner's or courier's cash-outs and the bank destination
     * typed for each. Those rows ARE the proof money was paid, so they stay; the decision is
     * written here so a deletion report names it instead of omitting it.
     */
    dataset: 'payout.withdrawals',
    reason:
      'Pencairan saldo pemilik waralaba dan kurir beserta tujuan rekeningnya: kelas FINANCIAL, ' +
      'retensi 10 tahun (bukti pembayaran, kewajiban perpajakan). Sama dengan order.orders.',
  },
  {
    /*
     * REF-02: referral-service was outside the erasure path entirely — no executor, no
     * exemption, not named in a deletion report. Closeout-plan DEFAULT, not yet confirmed by
     * the owner: a written exemption, not an anonymise endpoint. If that changes, the executor goes
     * in REMOTE_DATASETS and these two entries come out.
     */
    dataset: 'referral.referral_codes',
    reason:
      'Kode referral milik satu akun: hanya customerId (UUID) dan kode acak, tanpa nama, ' +
      'telepon atau alamat. Dasar pengecekan penyalahgunaan (satu orang hanya bisa diajak ' +
      'sekali) dan dasar poin yang sudah dibayarkan. Default rencana penutupan audit (REF-02), ' +
      'menunggu konfirmasi pemilik: retensi TETAP; menghapusnya membuka jalan untuk diajak ulang.',
  },
  {
    dataset: 'referral.referrals',
    reason:
      'Pasangan pengajak dan yang diajak (customerId, UUID), status, dan poin yang diberikan. ' +
      'Ia adalah catatan mengapa poin loyalti diberikan, dan satu-satunya pengaman agar ' +
      'seseorang tidak diajak dua kali. Tidak memuat nama, telepon atau alamat. Default ' +
      'rencana penutupan audit (REF-02), menunggu konfirmasi pemilik: retensi TETAP.',
  },
  {
    dataset: 'auth.audit_logs',
    reason:
      'Jejak audit: siapa masuk, mengubah, membuka, mengunduh atau ditolak, dari mana dan kapan. ' +
      'Kelas OPERATIONAL, jendela 734 hari; catatan uang, harga, gaji dan hak akses disimpan ' +
      '10 tahun (3650 hari), dengan eksekutor retensi yang berjalan dan penjaga di database yang ' +
      'menolak penghapusan sebelum waktunya dan perubahan baris. Menghapusnya atas permintaan ' +
      'berarti menghapus bukti bahwa penghapusan itu sendiri diminta dan disetujui.',
  },
  {
    dataset: 'auth.consent_records',
    reason:
      'Bukti persetujuan. Ia justru catatan yang membuktikan apa yang pernah disetujui dan ' +
      'kapan ditarik — termasuk penarikan yang menghasilkan permintaan penghapusan ini.',
  },
];

export const erasureExecutorProvider: Provider = {
  provide: ERASURE_EXECUTORS,
  inject: [AuthConfigService, AUTH_TOKENS.CustomerRepository, AUTH_TOKENS.Storage],
  useFactory: (
    config: AuthConfigService,
    customers: CustomerRepository,
    storage: StoragePort,
  ): ErasureExecutor[] => [
    new AvatarObjectErasure(customers, storage),
    ...REMOTE_DATASETS.map(
      (d) =>
        new RemoteErasureExecutor(
          d.dataset,
          config.serviceUrl(d.envKey),
          d.path,
          config.internalServiceKey,
        ),
    ),
    ...UNENFORCED_DATASETS.map((d) => new UnenforcedErasure(d.dataset, d.reason)),
  ],
};

export const erasureExemptionProvider: Provider = {
  provide: ERASURE_EXEMPTIONS,
  useValue: ERASURE_EXEMPTION_LIST,
};
