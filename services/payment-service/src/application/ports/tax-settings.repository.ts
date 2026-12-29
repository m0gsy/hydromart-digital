import { TaxRounding } from '@hydromart/platform';

export interface TaxSettingsRecord {
  ppnPercent: number;
  priceIncludesTax: boolean;
  /** How a fractional rupiah is resolved (M29-10). */
  taxRounding: TaxRounding;
  invoiceFormat: string;
  companyName: string;
  npwp: string;
  address: string;
  /** Null when no row has been saved yet (service defaults are returned). */
  updatedAt: Date | null;
  /** The depot whose own settings these are; null = the network's. */
  depotId: string | null;
}

export type TaxSettingsInput = Omit<TaxSettingsRecord, 'updatedAt' | 'depotId'>;

/** Tax & invoice settings (feature 19f): one row for the network, and one per depot that has its own. */
export interface TaxSettingsRepository {
  /** The row of that depot, or of the network when `depotId` is null. No falling back here. */
  get(depotId: string | null): Promise<TaxSettingsRecord | null>;
  upsert(depotId: string | null, input: TaxSettingsInput): Promise<TaxSettingsRecord>;
}
