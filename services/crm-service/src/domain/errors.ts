import { DomainError, HTTP_STATUS } from '@hydromart/platform';

export class BossRoleUnknownError extends DomainError {
  readonly code = 'BOSS_ROLE_UNKNOWN';
  readonly status = HTTP_STATUS.BAD_REQUEST;
  constructor() {
    super('bossRole is not a role that may read the AI team.');
  }
}

export class CampaignNotFoundError extends DomainError {
  readonly code = 'CAMPAIGN_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Kampanye tidak ditemukan.');
  }
}

export class CampaignNotDraftError extends DomainError {
  readonly code = 'CAMPAIGN_NOT_DRAFT';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Hanya kampanye berstatus draf yang bisa dikirim.');
  }
}

/** HD-14: the depot is on a quality hold, so its campaign is not made and not sent. */
export class CampaignDepotOnHoldError extends DomainError {
  readonly code = 'CAMPAIGN_DEPOT_ON_HOLD';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Depot ini sedang tidak melayani sementara, jadi kampanyenya tidak bisa dibuat atau dikirim.');
  }
}

export class CampaignNotCancellableError extends DomainError {
  readonly code = 'CAMPAIGN_NOT_CANCELLABLE';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Kampanye ini sudah selesai atau sudah dibatalkan.');
  }
}

export class ScheduledInPastError extends DomainError {
  readonly code = 'CAMPAIGN_SCHEDULED_IN_PAST';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Waktu kirim terjadwal sudah lewat.');
  }
}

export class NoRecipientsError extends DomainError {
  readonly code = 'CAMPAIGN_NO_RECIPIENTS';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor() {
    super('Kampanye butuh minimal satu penerima.');
  }
}

export class BroadcastNotFoundError extends DomainError {
  readonly code = 'BROADCAST_NOT_FOUND';
  readonly status = HTTP_STATUS.NOT_FOUND;
  constructor() {
    super('Siaran tidak ditemukan.');
  }
}

export class SegmentUnavailableError extends DomainError {
  readonly code = 'CAMPAIGN_SEGMENT_UNAVAILABLE';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(detail?: string) {
    super(`Segmen audiens tidak dapat diambil${detail ? `: ${detail}` : ''}.`);
  }
}

/**
 * F1b: this recipient switched promotional messages off.
 *
 * Thrown rather than returned quietly so the sweep records the recipient FAILED with this
 * sentence beside their number — which is what staff who pasted a list need to see.
 * Follows the pattern already in the sweep for a number with no Hydromart account.
 *
 * Only reachable from an EXPLICIT recipient list: a segment-resolved audience never
 * contains an opted-out customer, because customer-service filters them out of the
 * directory query before the campaign is even created.
 */
/**
 * CRM-2: the marketing preference could not be read, so the promo is held. Not an opt-out —
 * the recipient row says why, so staff can tell an outage from a customer's choice.
 */
export class MarketingPreferenceUnavailableError extends DomainError {
  readonly code = 'CRM_MARKETING_PREFERENCE_UNAVAILABLE';
  readonly status = 503;
  constructor() {
    super('preferensi promo pelanggan tidak bisa dibaca — pesan ditahan, tidak dikirim');
  }
}

export class RecipientOptedOutError extends DomainError {
  readonly code = 'CRM_RECIPIENT_OPTED_OUT';
  readonly status = 422;
  constructor() {
    super('pelanggan ini berhenti menerima info promo — tidak ada yang dikirim');
  }
}

/** CRM-6: an endpoint that is not a known push service is never stored or called. */
export class InvalidPushEndpointError extends DomainError {
  readonly code = 'CRM_PUSH_ENDPOINT_INVALID';
  readonly status = 400;
  constructor() {
    super('Endpoint push tidak dikenal.');
  }
}

/** CRM-5: a device already registered to another account, re-registered without its keys. */
export class PushEndpointTakenError extends DomainError {
  readonly code = 'CRM_PUSH_ENDPOINT_TAKEN';
  readonly status = 409;
  constructor() {
    super('Perangkat ini terdaftar untuk akun lain.');
  }
}

/** HD-17: an AI suggestion id was already used for a different draft. The same id means the same draft. */
export class AiSuggestionReusedError extends DomainError {
  readonly code = 'AI_SUGGESTION_REUSED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('This X-AI-Suggestion-Id already made a different draft.');
  }
}

/** HD-24: the voucher a WhatsApp campaign would offer cannot be offered (reason = `OfferRefusal`). */
export class WaOfferInvalidError extends DomainError {
  readonly code = 'WA_OFFER_INVALID';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(readonly reason: string) {
    super(`Voucher ini tidak bisa ditawarkan lewat WhatsApp (${reason}).`);
  }
}

/** HD-24: a paid WhatsApp campaign is sent by a second HQ person, never by the one who made it or by the depot. */
export class WaNeedsHqApprovalError extends DomainError {
  readonly code = 'WA_NEEDS_HQ_APPROVAL';
  readonly status = HTTP_STATUS.FORBIDDEN;
  constructor(selfApproval = false) {
    super(selfApproval ? 'Kampanye WhatsApp harus disetujui orang HQ lain, bukan pembuatnya.' : 'Menunggu persetujuan HQ.');
  }
}

/** HD-24: this month's MARKETING cap cannot take the whole campaign. */
export class WaCapShortError extends DomainError {
  readonly code = 'WA_CAP_SHORT';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  constructor(readonly room: number, readonly needed: number) {
    super(`Kuota promo WhatsApp bulan ini tinggal ${room}, kampanye butuh ${needed}.`);
  }
}

/** HD-24: the AI web has not pulled the STOP list lately, so nobody can be told whom they may message. */
export class WaStopListStaleError extends DomainError {
  readonly code = 'WA_STOP_LIST_STALE';
  readonly status = HTTP_STATUS.SERVICE_UNAVAILABLE;
  constructor() {
    super('Daftar berhenti promo belum diperbarui; coba lagi sebentar.');
  }
}

/** HD-24: the recipient is passed over for a reason (the code), not failed: recorded SKIPPED. */
export class WaMarketingSkippedError extends RecipientOptedOutError {
  constructor(readonly reason: string) {
    super();
    this.message = reason;
  }
}

/**
 * HD-24: not now (stale STOP list, cap full or paused, a voucher that stopped being valid): back to PENDING for a
 * day, then SKIPPED. Never FAILED: nothing is wrong with the recipient.
 */
export class WaMarketingHoldError extends MarketingPreferenceUnavailableError {
  constructor(readonly reason: string) {
    super();
    this.message = reason;
  }
}
