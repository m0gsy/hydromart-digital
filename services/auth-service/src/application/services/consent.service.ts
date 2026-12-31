import { Inject, Injectable, Optional } from '@nestjs/common';

import { ConsentNotWithdrawableError, PromotionsWhileRestrictedError } from '../../domain/errors/auth.errors';
import {
  CONSENT_PURPOSES,
  ConsentPurpose,
  ConsentRecord,
  MANDATORY_PURPOSES,
  currentConsents,
  isWithdrawable,
} from '../../domain/data-subject/consent';
import { ConsentLagPage, ConsentLagReader, ConsentRepository } from '../ports/consent.repository';
import { CustomerDataPort } from '../ports/customer-data.port';
import { SignupStatement } from '../ports/otp-token.repository';
import { AUTH_TOKENS } from '../tokens';

/**
 * Version of the Terms + Privacy text a consent row was recorded against.
 *
 * A date rather than a counter, because it is checkable: it is the later of the two
 * documents' `effective` dates (apps/web/src/lib/dictionaries/{id,en}/{terms,privacy}.ts), so
 * a support agent can line a stored version up against the documents a customer is reading.
 * apps/web/test/legal-versions.test.ts fails when it is not, so a change to either text that
 * moves its `effective` line cannot leave this behind.
 *
 * It read '1.0' from 2026-07-29 — the ledger migration, which also backfilled every
 * existing customer at that value — until 2026-08-29, when the Terms of Service were
 * written for the first time. So every production row still names a version whose Terms
 * document did not exist on the day it was agreed to, and `pendingAcceptance` below is
 * what makes that fact answerable instead of merely stored.
 *
 * 2026-09-02: the privacy policy gained two disclosures it should always have carried —
 * payment-proof photos (CA-3-07) and franchise-applicant data (CA-3-53). Bumping costs
 * nothing anybody can be locked out by: `pendingAcceptance` is read-only, so an older
 * acceptance stays granted and the bump only moves those accounts onto the "still to be
 * asked" list.
 *
 * 2026-10-14: the Terms moved their `effective` line (#664) and this did not move with them,
 * so signups from then until HD-8 are recorded against 2026-09-02 while agreeing to the
 * 14 October Terms. Those rows stay as written; the test above is what stops a repeat.
 *
 * 2026-11-23 (HD-8): the privacy policy now says that the campaign code of a link someone
 * arrived by is kept with their signup or their franchise application.
 *
 * 2026-11-24 (D8): the privacy policy now says BiznetGio NEO also holds the database backup
 * copies, encrypted before they leave the server with a key NEO does not hold.
 *
 * 2026-12-05: the privacy policy now names its controller, PT Indowater Air Minum (the brand
 * owner, which registers the customer app as its electronic system), and a postal address for
 * requests.
 *
 * 2026-12-17: the privacy policy now names Backblaze (United States), which holds a second, encrypted
 * backup copy it cannot open.
 *
 * 2026-12-21: the privacy policy now has an "Activity log" section: what is recorded about an account
 * (what was done, when, the internet address and device type), who may read it, and how long it is kept.
 *
 * 2026-12-23: the privacy policy now has a "WhatsApp" section: the customer service number 0811-151-921 is
 * run by PT Hydromart Kelola Profesional as the controller of its conversations and notifications, what is
 * kept and for how long; and it names Meta (WhatsApp Business Platform), which delivers those messages.
 *
 * 2026-12-29: the Terms ask for an age of 18 or a parent's or guardian's permission (F-021); the privacy
 * policy says the same, names the right to limit processing, and has sections for agents and for staff.
 *
 * 2026-12-30: the privacy policy names Cloudflare, whose servers every visit passes while the flood switch
 * is on (F-014, docs/RUNBOOK_DDOS.md).
 */
export const CONSENT_DOCUMENT_VERSION = '2026-12-30';

export interface ConsentStateEntry {
  purpose: ConsentPurpose;
  granted: boolean;
  mandatory: boolean;
  withdrawable: boolean;
  /** Null when this purpose has never been put to the customer. */
  decidedAt: Date | null;
  documentVersion: string | null;
  /**
   * Recorded against older wording than the version in force. Purely a fact about the
   * row: no row at all is `false`, because "never asked" has no document to be behind.
   * Whether being outdated should prompt anything is policy, and lives in
   * `pendingAcceptance` — not here.
   */
  outdated: boolean;
}

/** Page size when the caller names none. */
export const FLEET_LAG_DEFAULT_LIMIT = 50;
/**
 * Hard ceiling on the fleet report, enforced here and not only in the DTO.
 *
 * Every production consent row still reads '1.0' (the backfill in migration
 * 20260729080000 wrote that value for every account), so on the day this goes live the
 * "behind" list is very nearly the entire customer base. An unbounded version of this
 * route would hand back the whole table on its first call.
 */
export const FLEET_LAG_MAX_LIMIT = 100;

/** A fleet page plus the version it was measured against. */
export interface ConsentLagReport extends ConsentLagPage {
  documentVersion: string;
}

/**
 * UU PDP tahap 2. Consent is now a ledger rather than an inference from `createdAt`,
 * which is what made "withdraw" impossible in tahap 1.
 *
 * Withdrawal is offered only for optional purposes. Withdrawing TERMS/PRIVACY would
 * leave a live account with no lawful basis to process the orders it keeps placing —
 * a state nothing downstream can honour. That request is deletion, and the error says so
 * rather than silently doing nothing.
 */
@Injectable()
export class ConsentService {
  constructor(
    @Inject(AUTH_TOKENS.ConsentRepository) private readonly consents: ConsentRepository,
    /**
     * The same provider, asked for by its fleet-reading half. Split from `consents` on
     * purpose: reading one customer's ledger and scanning every account are different
     * powers, and only this parameter carries the second one.
     */
    @Inject(AUTH_TOKENS.ConsentRepository) private readonly fleet?: ConsentLagReader,
    /*
     * CA-3-48: where a MARKETING decision has to land to actually stop mail. Optional so
     * every existing test that builds this service with a ledger alone keeps compiling —
     * `set` simply records, as it did, when nothing is bound.
     */
    @Optional()
    @Inject(AUTH_TOKENS.CustomerDataPort)
    private readonly customerData?: CustomerDataPort,
  ) {}

  /**
   * Registration: the signup checkboxes become real rows instead of a remembered click. Called once per
   * account, when the code of the request that said it is typed in.
   */
  async recordRegistrationConsent(
    customerId: string,
    { marketing, ageStatement, source }: SignupStatement,
  ): Promise<void> {
    // Only record MARKETING when it was actually offered and ticked. Writing `false`
    // for an unasked question would turn "never asked" into "refused". The age statement is the
    // same: an app from before the question (F-021) did not ask it.
    const said: ConsentPurpose[] = [
      ...MANDATORY_PURPOSES,
      ...(ageStatement ? (['AGE_OR_GUARDIAN'] as const) : []),
      ...(marketing ? (['MARKETING'] as const) : []),
    ];
    await this.consents.recordMany(
      said.map((purpose) => ({
        customerId,
        purpose,
        granted: true,
        documentVersion: CONSENT_DOCUMENT_VERSION,
        source,
      })),
    );
  }

  /**
   * F-019 (UU PDP Pasal 11): from here on the account is served and nothing else. Promotions stop
   * through the switch that already stops them; the lists staff work from ask `restrictedAmong`.
   *
   * The switch first, and allowed to throw, for the reason `set` gives: a restriction that did not
   * take effect must not be on record as one that did.
   */
  async restrict(customerId: string): Promise<void> {
    if (this.customerData) await this.customerData.setMarketingAllowed(customerId, false);
    await this.consents.recordMany(
      (['RESTRICTION', 'MARKETING'] as const).map((purpose) => ({
        customerId,
        purpose,
        granted: purpose === 'RESTRICTION',
        documentVersion: CONSENT_DOCUMENT_VERSION,
        source: 'data-request',
      })),
    );
  }

  /** The customer ends it themselves. Promotions stay off until they turn them on again. */
  async liftRestriction(customerId: string): Promise<void> {
    if (!(await this.restrictedSince(customerId))) return;
    await this.consents.record({
      customerId,
      purpose: 'RESTRICTION',
      granted: false,
      documentVersion: CONSENT_DOCUMENT_VERSION,
      source: 'account-settings',
    });
  }

  /** When the restriction in force began, or null when there is none. */
  async restrictedSince(customerId: string): Promise<Date | null> {
    const restriction: ConsentPurpose = 'RESTRICTION';
    const row = currentConsents(await this.consents.listForCustomer(customerId)).get(restriction);
    return row?.granted ? row.recordedAt : null;
  }

  restrictedAmong(customerIds: string[]): Promise<string[]> {
    return this.consents.restrictedAmong(customerIds);
  }

  /**
   * WhatsApp ordering: the customer tapped a pay button under a summary that names the Syarat and
   * Kebijakan Privasi and links both. Records only what `pendingAcceptance` still lists (never
   * re-stamps an acceptance already current), with source 'whatsapp', and answers what it recorded.
   * Two calls racing may both write: the ledger records decisions, so a second row is harmless.
   */
  async recordWhatsAppAcceptance(customerId: string): Promise<ConsentPurpose[]> {
    return this.recordSaid(customerId, await this.pendingAcceptance(customerId), 'whatsapp');
  }

  /**
   * F-035: the customer pressed "Setuju" on the app's consent screen, shown to an account with no
   * consent on record. That screen states the same three things as signup, so the age statement is
   * recorded with the two documents, unless the ledger already holds it. A change to what the
   * screen says (`account.consentPrompt` in the web dictionaries) changes what this may record.
   */
  async recordScreenAcceptance(customerId: string): Promise<ConsentPurpose[]> {
    const pending = await this.pendingAcceptance(customerId);
    const age: ConsentPurpose = 'AGE_OR_GUARDIAN';
    const said = currentConsents(await this.consents.listForCustomer(customerId));
    const purposes = said.get(age)?.granted ? pending : [...pending, age];
    return this.recordSaid(customerId, purposes, 'consent-screen');
  }

  private async recordSaid(
    customerId: string,
    purposes: ConsentPurpose[],
    source: string,
  ): Promise<ConsentPurpose[]> {
    if (purposes.length > 0) {
      await this.consents.recordMany(
        purposes.map((purpose) => ({
          customerId,
          purpose,
          granted: true,
          documentVersion: CONSENT_DOCUMENT_VERSION,
          source,
        })),
      );
    }
    return purposes;
  }

  /** Every purpose with its current answer — including ones never asked. */
  async stateFor(customerId: string): Promise<ConsentStateEntry[]> {
    const latest = currentConsents(await this.consents.listForCustomer(customerId));
    return CONSENT_PURPOSES.map((purpose) => {
      const record = latest.get(purpose);
      return {
        purpose,
        granted: record?.granted ?? false,
        mandatory: !isWithdrawable(purpose),
        withdrawable: isWithdrawable(purpose),
        decidedAt: record?.recordedAt ?? null,
        documentVersion: record?.documentVersion ?? null,
        outdated: record ? record.documentVersion !== CONSENT_DOCUMENT_VERSION : false,
      };
    });
  }

  /**
   * The mandatory purposes this customer still has to accept at the version in force:
   * agreed against older wording, or never recorded at all (accounts that predate the
   * ledger, and anyone the '1.0' backfill missed).
   *
   * Read-only ON PURPOSE, and this is the whole design. Bumping the version must never
   * revoke anything retroactively: the earlier acceptance stays granted, no order in
   * flight loses its lawful basis, and nobody is shut out of their account over wording
   * they were never shown. Appearing here means "still to be asked" — the same
   * "never asked != refused" rule the ledger already keeps, applied to a second document.
   * Only the customer can turn that into a refusal.
   *
   * MARKETING is deliberately never on this list even when its row is outdated: a fresh
   * opt-in prompt that the customer ignores would quietly read as a withdrawal of an
   * opt-in they already gave.
   */
  async pendingAcceptance(customerId: string): Promise<ConsentPurpose[]> {
    const state = await this.stateFor(customerId);
    return state
      .filter((entry) => entry.mandatory && (!entry.granted || entry.outdated))
      .map((entry) => entry.purpose);
  }

  /**
   * Grant or withdraw one optional purpose. Idempotent by nature: setting the same value
   * twice appends a second row, which is correct — the ledger records decisions, not
   * state, and "confirmed again on this date" is a real fact.
   */
  async set(
    customerId: string,
    purpose: ConsentPurpose,
    granted: boolean,
    source = 'account-settings',
  ): Promise<ConsentRecord> {
    if (!granted && !isWithdrawable(purpose)) {
      throw new ConsentNotWithdrawableError(purpose);
    }
    if (purpose === 'MARKETING' && granted && (await this.restrictedSince(customerId))) {
      throw new PromotionsWhileRestrictedError();
    }
    /*
     * CA-3-48 — the switch that records the decision, and the switch that acts on it, were
     * two different switches, and only one of them was labelled "Persetujuan".
     *
     * Nothing in the send path reads this ledger. What it reads is `categories.marketing`
     * in customer-service: crm-service checks it before every promotional message and the
     * audience query joins on it. So a customer who withdrew marketing consent here kept
     * receiving promotions, and had no way to tell that the identical-looking toggle two
     * panels up was the one that worked.
     *
     * Pushed BEFORE the ledger row is written, and deliberately allowed to throw. A
     * withdrawal that did not take effect must not be reported as recorded — the customer
     * would walk away believing they had opted out. The screen shows the error and the
     * toggle springs back, which is the truth.
     */
    if (purpose === 'MARKETING' && this.customerData) {
      await this.customerData.setMarketingAllowed(customerId, granted);
    }
    return this.consents.record({
      customerId,
      purpose,
      granted,
      documentVersion: CONSENT_DOCUMENT_VERSION,
      source,
    });
  }

  /** Full history, for the customer's own view and for proving what happened when. */
  history(customerId: string): Promise<ConsentRecord[]> {
    return this.consents.listForCustomer(customerId);
  }

  /**
   * How much of the customer base is behind the version in force — head office's question,
   * not a customer's, and the counterpart to `pendingAcceptance`.
   *
   * Asks about MANDATORY_PURPOSES only, for the same reason `pendingAcceptance` does: a
   * marketing opt-in given under older wording is still an opt-in, and listing it as
   * "owed" would invite someone to re-prompt and read the silence as a withdrawal.
   *
   * Reports; enforces nothing. Whether the accounts it names are re-prompted at next
   * login, grandfathered on the old wording, or left alone is the OWNER'S decision — it is
   * not a default this code is allowed to take quietly, and there is no switch here that
   * takes it. Note what the number will say on day one: every production row was
   * backfilled at '1.0', so nearly the whole base lands in `outdated`. That is the correct
   * answer to the question asked, not a bug in the report.
   */
  async fleetLag(query: { limit?: number; cursor?: string }): Promise<ConsentLagReport> {
    if (!this.fleet) {
      // A compliance report that answers "nobody is behind" because it was wired wrong is
      // worse than no report. Refuse loudly instead.
      throw new Error('ConsentService has no fleet reader: cannot answer fleet-wide lag');
    }
    const page = await this.fleet.mandatoryLag({
      version: CONSENT_DOCUMENT_VERSION,
      purposes: MANDATORY_PURPOSES,
      limit: Math.min(query.limit ?? FLEET_LAG_DEFAULT_LIMIT, FLEET_LAG_MAX_LIMIT),
      cursor: query.cursor,
    });
    return { documentVersion: CONSENT_DOCUMENT_VERSION, ...page };
  }
}
