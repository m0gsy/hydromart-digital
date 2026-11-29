import { DraftSource } from '../../domain/draft-source';
import { CampaignChannel } from '../../domain/channel';
import { CampaignStatus } from '../../domain/campaign-status';
import { RecipientStatus } from '../../domain/recipient-status';

export interface CampaignRecipientRecord {
  id: string;
  campaignId: string;
  customerId: string | null;
  phone: string;
  name: string | null;
  status: RecipientStatus;
  error: string | null;
  sentAt: Date | null;
  createdAt: Date;
}

export interface CampaignRecord {
  id: string;
  name: string;
  channel: CampaignChannel;
  messageTemplate: string;
  status: CampaignStatus;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  sentAt: Date | null;
  /** When it becomes due. NULL = immediately, which is what every pre-scheduling row meant. */
  scheduledFor: Date | null;
  /** HD-17: STAFF, or AI = a DRAFT the AI web made; staff review it and press Kirim. */
  source: DraftSource;
  aiSuggestionId: string | null;
  aiReason: string | null;
  aiRequestHash: string | null;
  /** HD-14: the depot a depot campaign was made for; null/absent = network-wide or older. */
  depotId?: string | null;
  /** HD-24: a WHATSAPP campaign's Meta template, voucher and the parameters fixed at create. */
  waTemplate?: string | null;
  offerVoucherId?: string | null;
  offerSnapshot?: Record<string, string> | null;
  recipients: CampaignRecipientRecord[];
}

/** A recipient from the explicit staff-supplied list (customerId + name optional). */
export interface CreateRecipientData {
  customerId?: string | null;
  phone: string;
  name?: string | null;
}

export interface CreateCampaignData {
  createdBy: string;
  name: string;
  messageTemplate: string;
  recipients: CreateRecipientData[];
  /** When it becomes due. Absent/null = immediately, the pre-scheduling behaviour. */
  scheduledFor?: Date | null;
  /** HD-17: omitted = STAFF. */
  source?: DraftSource;
  aiSuggestionId?: string;
  aiReason?: string;
  aiRequestHash?: string;
  /** HD-14: set by a depot campaign. */
  depotId?: string;
  /** HD-24: a WhatsApp campaign (omitted = IN_APP). */
  channel?: CampaignChannel;
  waTemplate?: string;
  offerVoucherId?: string;
  offerSnapshot?: Record<string, string>;
}

export interface CampaignRepository {
  /** Persist a DRAFT campaign and its PENDING recipients atomically ($transaction). */
  create(data: CreateCampaignData): Promise<CampaignRecord>;
  /** HD-17: the draft an AI suggestion id already made, if any. */
  findByAiSuggestionId(aiSuggestionId: string): Promise<CampaignRecord | null>;
  /** Load a campaign with its recipients, or null if it does not exist. */
  findById(id: string): Promise<CampaignRecord | null>;
  /** Load just the recipients for a campaign. */
  findByIdRecipients(id: string): Promise<CampaignRecipientRecord[]>;
  /** Paginated campaign list (recipients omitted from list items). */
  list(
    page: number,
    limit: number,
    createdBy?: string,
  ): Promise<{ items: CampaignRecord[]; total: number }>;
  /**
   * Claim a DRAFT campaign for dispatch. Conditional on `status: DRAFT` in the WHERE, so
   * two simultaneous sends cannot both pass a read-then-write check and double-broadcast
   * to real customers (B-17). False = somebody else already claimed it.
   */
  markSending(id: string): Promise<boolean>;
  /**
   * Campaigns still mid-broadcast, oldest first, for the sweep to continue. HD-14: `exceptDepotIds` leaves
   * out the campaigns of depots on a quality hold IN THE QUERY, so a few held ones cannot fill the
   * sweep's small batch and starve everyone else (network-wide campaigns, depotId null, always stay).
   */
  findSending(
    limit: number,
    now: Date,
    exceptDepotIds?: readonly string[],
    exceptChannel?: CampaignChannel,
  ): Promise<CampaignRecord[]>;
  /**
   * Claim up to `limit` PENDING recipients of one campaign by moving them to SENDING, and
   * return only the rows this call actually moved. The claim is the WHERE clause: a
   * concurrent sweep tick reads back nothing and messages nobody twice.
   */
  claimRecipients(campaignId: string, limit: number): Promise<CampaignRecipientRecord[]>;
  /** How many of a campaign's recipients are in each terminal/queue state. */
  tally(
    campaignId: string,
  ): Promise<{ pending: number; sent: number; failed: number; skipped: number }>;
  /** Record a single recipient's delivery outcome. */
  recordRecipientResult(
    recipientId: string,
    status: RecipientStatus,
    error: string | null,
    sentAt: Date | null,
  ): Promise<void>;
  /**
   * Close a campaign (default SENT; COMPLETED_WITH_FAILURES when somebody failed) and store the
   * final counts + sentAt. Only a campaign still SENDING is closed: one cancelled meanwhile
   * stays cancelled.
   */
  finalize(
    id: string,
    sentCount: number,
    failedCount: number,
    sentAt: Date,
    status?: CampaignStatus,
  ): Promise<CampaignRecord>;
  /**
   * CRM-04: stop a DRAFT or SENDING campaign (conditional on that status, so a finished one is
   * never reopened) and mark its still-PENDING recipients SKIPPED. False = nothing to cancel.
   */
  cancel(id: string): Promise<boolean>;
}
