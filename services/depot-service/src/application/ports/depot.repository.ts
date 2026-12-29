import { OwnershipType } from '../../domain/inventory';
import type { DepotOwnerShare } from '../../domain/depot-owners';
import type { QualityHoldFlag } from '../../domain/quality-hold';
import type { ServiceArea } from '../../domain/service-area';

export interface DayHours {
  open: string;
  close: string;
  /** Both or neither; the break is inside open..close. The JSON column and order-service carry it. */
  breakStart?: string;
  breakEnd?: string;
}
export type OperatingHours = Partial<
  Record<'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun', DayHours>
>;
export interface Holiday {
  date: string;
  label?: string;
}

export interface DepotRecord {
  id: string;
  code: string;
  name: string;
  ownershipType: OwnershipType;
  address: string;
  city: string;
  province: string;
  lat: number;
  lng: number;
  serviceRadiusKm: number;
  deliveryFee: number;
  minOrderAmount: number | null;
  /** The primary owner, mirrored from `owners` for older readers. Null = company-run / unassigned. */
  ownerId: string | null;
  /** Current owners and their revenue shares (open generation); empty for a company depot. */
  owners?: DepotOwnerShare[];
  /** Assistant supervisor (auth account id) overseeing this depot; null = unassigned. */
  assistantSupervisorId: string | null;
  /** The depot's own WhatsApp number for operational messages; null = use the ops number. */
  contactPhone: string | null;
  paymentBankName: string | null;
  paymentBankAccountNumber: string | null;
  paymentBankAccountHolder: string | null;
  paymentQrisImageUrl: string | null;
  operatingHours: OperatingHours;
  holidays: Holiday[];
  /** Drawn polygons; null/absent = serve by `serviceRadiusKm`. Not read by routing yet. */
  serviceArea?: ServiceArea | null;
  /** HD-14: whether the depot is on a quality hold (no reason, no note); absent on a freshly created row. */
  qualityHold?: QualityHoldFlag;
  active: boolean;
  /** The owner who closed it; null on a closed depot = head office did. */
  closedBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DepotQuery {
  page: number;
  limit: number;
  ownershipType?: OwnershipType;
  search?: string;
  depotIds?: readonly string[];
  ownerId?: string;
  /** When true, only active depots are returned (public browse). */
  activeOnly: boolean;
}

export interface CreateDepotData {
  code: string;
  name: string;
  ownershipType: OwnershipType;
  address: string;
  city: string;
  province: string;
  lat: number;
  lng: number;
  serviceRadiusKm: number;
  deliveryFee: number;
  minOrderAmount: number | null;
  ownerId: string | null;
  /** When present, replaces the owner set atomically (the service keeps `ownerId` = primary). */
  owners?: DepotOwnerShare[];
  assistantSupervisorId?: string | null;
  contactPhone?: string | null;
  paymentBankName?: string | null;
  paymentBankAccountNumber?: string | null;
  paymentBankAccountHolder?: string | null;
  paymentQrisImageUrl?: string | null;
  operatingHours: OperatingHours;
  holidays: Holiday[];
  serviceArea?: ServiceArea | null;
}

export type UpdateDepotData = Partial<CreateDepotData & { active: boolean; closedBy: string | null }>;

export interface DepotRepository {
  search(query: DepotQuery): Promise<{ items: DepotRecord[]; total: number }>;
  findById(id: string, activeOnly: boolean): Promise<DepotRecord | null>;
  /**
   * The same read for several ids at once, so a caller holding a list does not issue one
   * query per row. Rows that do not exist are simply absent — the caller decides what a
   * missing depot means, which is not the same for a name lookup and an access check.
   */
  findManyByIds(ids: string[], activeOnly: boolean): Promise<DepotRecord[]>;
  /**
   * Does this depot exist at all? Asked by the `requireDepot` guard at the top of nearly
   * every depot-scoped call — 47 call sites (audit S-19) — which used to read the whole
   * row and throw it away. A depot is never deleted, so a positive answer is remembered
   * for the life of the process; a negative one always goes to the database, which is what
   * lets a depot created a second ago be found.
   */
  exists(id: string): Promise<boolean>;
  findByCode(code: string): Promise<DepotRecord | null>;
  /**
   * Several codes in one query, for the bulk import that must know which of 500 rows already
   * exist. Codes with no depot are simply absent; active and inactive depots both count,
   * because `code` is unique across both.
   */
  findManyByCodes(codes: string[]): Promise<DepotRecord[]>;
  /** All depots owned by an owner (active and inactive — an owner manages their own). */
  findByOwner(ownerId: string): Promise<DepotRecord[]>;
  /**
   * The owners that applied at `asOf`: rows opened at or before it and not closed until after
   * it. Empty when none applied (a company depot, or a moment before the depot existed).
   */
  ownersAsOf(depotId: string, asOf: Date): Promise<DepotOwnerShare[]>;
  create(data: CreateDepotData): Promise<DepotRecord>;
  update(id: string, patch: UpdateDepotData): Promise<DepotRecord>;
}
