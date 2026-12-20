import type {
  CampaignStatus,
  ChurnRiskBand,
  InventoryItemType,
  MembershipTier,
  PaymentMethod,
  PaymentStatus,
} from './types';

/**
 * The words for the codes the server sends (CASH, PAID, GOLD, HIGH…), so a screen shows a
 * word and never the code. Each helper takes the screen's own `t`, like `roleLabel` does, and
 * answers with the code itself when its map does not know it: an odd value from a newer server
 * reads as itself, not as a missing key or a blank.
 *
 * Every map is typed on the union it covers, so a new member of that union fails to compile
 * here until it has a word.
 */
type Translate = (key: string) => string;

function word(
  t: Translate,
  keys: Readonly<Record<string, string>>,
  code: string | null | undefined,
): string {
  if (!code) return '';
  // `hasOwnProperty`, so a code called "constructor" is unknown rather than a function.
  const key = Object.prototype.hasOwnProperty.call(keys, code) ? keys[code] : undefined;
  return key ? t(key) : code;
}

// The method and status words already live with the HQ payments screen and the payment-recon
// badge; this reads them instead of keeping a second copy.
const PAYMENT_METHOD: Record<PaymentMethod, string> = {
  CASH: 'hq.payments.unsettled.method.CASH',
  TRANSFER: 'hq.payments.unsettled.method.TRANSFER',
  QRIS: 'hq.payments.unsettled.method.QRIS',
  EWALLET: 'hq.payments.unsettled.method.EWALLET',
  VA: 'hq.payments.unsettled.method.VA',
};

const PAYMENT_STATUS: Record<PaymentStatus, string> = {
  PENDING: 'dashB.paymentRecon.pending',
  PAID: 'dashB.paymentRecon.settled',
  FAILED: 'dashB.paymentRecon.failed',
  CANCELLED: 'dashB.paymentRecon.cancelled',
  REFUNDED: 'dashB.paymentRecon.refunded',
};

const TIER: Record<MembershipTier, string> = {
  REGULAR: 'labels.tier.REGULAR',
  SILVER: 'labels.tier.SILVER',
  GOLD: 'labels.tier.GOLD',
  PLATINUM: 'labels.tier.PLATINUM',
};

const CHURN_RISK: Record<ChurnRiskBand, string> = {
  HIGH: 'labels.risk.HIGH',
  MEDIUM: 'labels.risk.MEDIUM',
  LOW: 'labels.risk.LOW',
};

const ITEM_TYPE: Record<InventoryItemType, string> = {
  AIR: 'labels.itemType.AIR',
  GALON: 'labels.itemType.GALON',
  TUTUP: 'labels.itemType.TUTUP',
  SEGEL: 'labels.itemType.SEGEL',
  PRODUK: 'labels.itemType.PRODUK',
};

const CAMPAIGN_STATUS: Record<CampaignStatus, string> = {
  DRAFT: 'labels.campaignStatus.DRAFT',
  SENDING: 'labels.campaignStatus.SENDING',
  SENT: 'labels.campaignStatus.SENT',
  COMPLETED_WITH_FAILURES: 'labels.campaignStatus.COMPLETED_WITH_FAILURES',
  CANCELLED: 'labels.campaignStatus.CANCELLED',
};

// `Campaign.channel` is a plain string on the wire; these are the two the CRM service writes.
const CAMPAIGN_CHANNEL: Record<'WHATSAPP' | 'IN_APP', string> = {
  WHATSAPP: 'labels.campaignChannel.WHATSAPP',
  IN_APP: 'labels.campaignChannel.IN_APP',
};

// `ownershipType` is a plain string on the wire; HKP is the central company's own depot.
const OWNERSHIP: Record<'HKP' | 'WARALABA', string> = {
  HKP: 'hq.depots.ownership.central',
  WARALABA: 'hq.depots.ownership.franchise',
};

// What an import endpoint says happened to one row.
const IMPORT_ROW: Record<'created' | 'updated' | 'skipped' | 'failed', string> = {
  created: 'opsFix.import.rowStatus.created',
  updated: 'opsFix.import.rowStatus.updated',
  skipped: 'opsFix.import.rowStatus.skipped',
  failed: 'opsFix.import.rowStatus.failed',
};

export const paymentMethodLabel = (t: Translate, method: string | null | undefined): string =>
  word(t, PAYMENT_METHOD, method);

export const paymentStatusLabel = (t: Translate, status: string | null | undefined): string =>
  word(t, PAYMENT_STATUS, status);

export const tierLabel = (t: Translate, tier: string | null | undefined): string =>
  word(t, TIER, tier);

export const churnRiskLabel = (t: Translate, band: string | null | undefined): string =>
  word(t, CHURN_RISK, band);

export const itemTypeLabel = (t: Translate, itemType: string | null | undefined): string =>
  word(t, ITEM_TYPE, itemType);

export const campaignStatusLabel = (t: Translate, status: string | null | undefined): string =>
  word(t, CAMPAIGN_STATUS, status);

export const campaignChannelLabel = (t: Translate, channel: string | null | undefined): string =>
  word(t, CAMPAIGN_CHANNEL, channel);

export const ownershipLabel = (t: Translate, ownershipType: string | null | undefined): string =>
  word(t, OWNERSHIP, ownershipType);

export const importRowLabel = (t: Translate, status: string | null | undefined): string =>
  word(t, IMPORT_ROW, status);

/**
 * The inbox's title for a notification event (`notifications.events`). That list is long and
 * grows with the CRM service, so it is not mirrored here: a miss comes back from `t` as the key
 * itself, and the event reads as itself instead.
 */
export function eventLabel(t: Translate, event: string | null | undefined): string {
  if (!event) return '';
  const key = `notifications.events.${event}`;
  const found = t(key);
  return found === key ? event : found;
}
