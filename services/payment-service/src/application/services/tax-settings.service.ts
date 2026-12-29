import { Inject, Injectable } from '@nestjs/common';
import { assertFresh } from '@hydromart/platform';

import {
  TaxSettingsInput,
  TaxSettingsRecord,
  TaxSettingsRepository,
} from '../ports/tax-settings.repository';
import { PAYMENT_TOKENS } from '../tokens';
import { DEFAULT_TAX_ROUNDING, TaxRounding } from '@hydromart/platform';

/**
 * Defaults returned before HQ has saved any tax settings. These are editable config
 * defaults, not fabricated runtime data — the finance admin overrides them via PUT.
 *
 * CA-2-52 — owner decision 2026-09-04: the business is not PKP yet, so nothing tax-shaped
 * gets built. But 11 was the shipped default and there is no seed row and no SQL default,
 * so on an untouched database the invoice screen printed a "PPN 11%" line and an NPWP
 * header over a real customer's real order, with a Print button — a faktur-shaped document
 * issued by a business with no right to issue one. Nobody switched that on; it was on.
 *
 * 0 is the honest default: no rate is set, so no tax line is printed. The screen and the
 * settings form stay exactly where they are for the day the business registers, and the
 * whole feature comes back by typing a rate into /hq/tax.
 */
const DEFAULTS: TaxSettingsRecord = {
  ppnPercent: 0,
  priceIncludesTax: true,
  taxRounding: DEFAULT_TAX_ROUNDING,
  invoiceFormat: 'HM/{YYYY}/{MM}/{SEQ}',
  companyName: 'PT Hydromart Nusantara',
  npwp: '',
  address: '',
  updatedAt: null,
  depotId: null,
};

/**
 * Tax & invoice settings (feature 19f); feeds the invoice preview (24d). The network has one row. A
 * franchise owner who is another company may give a depot of theirs its own (owner, 2026-12-29); every
 * other depot uses the network's.
 */
@Injectable()
export class TaxSettingsService {
  constructor(
    @Inject(PAYMENT_TOKENS.TaxSettingsRepository)
    private readonly repo: TaxSettingsRepository,
  ) {}

  /** What applies at that depot. `depotId` on the answer says whose settings they are. */
  async get(depotId: string | null = null): Promise<TaxSettingsRecord> {
    const own = depotId ? await this.repo.get(depotId) : null;
    return own ?? (await this.repo.get(null)) ?? DEFAULTS;
  }

  /**
   * CA-2-63: omitting the rounding method keeps what is STORED, not the default.
   *
   * The line here used to read `input.taxRounding ?? DEFAULT_TAX_ROUNDING`, and the comment
   * above it said that kept "the legal default rather than clearing it". Both halves were
   * true and together they were the bug: keeping the default is not keeping the value. A
   * tax admin who had deliberately chosen a different rounding method had it silently
   * reverted by the NEXT save of any other field — and the console's own tax form has no
   * rounding control at all, so every save it makes omits the field. The setting could be
   * changed and could not be kept.
   *
   * Falling back to the default only when there is no stored row is the difference between
   * "we do not know yet" and "you did not mention it this time".
   */
  async update(
    input: Omit<TaxSettingsInput, 'taxRounding'> & { taxRounding?: TaxRounding },
    seenUpdatedAt?: string,
    depotId: string | null = null,
  ): Promise<TaxSettingsRecord> {
    const stored = await this.repo.get(depotId);
    // CA-2-53: two finance admins on /hq/tax at once used to produce whichever of them
    // saved last, with the other's rate gone and neither of them told. The stored row's
    // own timestamp is the version; a caller who saw an older one is refused (409).
    assertFresh(stored?.updatedAt ?? null, seenUpdatedAt);
    return this.repo.upsert(depotId, {
      ...input,
      taxRounding: input.taxRounding ?? stored?.taxRounding ?? DEFAULT_TAX_ROUNDING,
    });
  }
}
