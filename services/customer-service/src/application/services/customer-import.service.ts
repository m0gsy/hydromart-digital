import { Inject, Injectable } from '@nestjs/common';

import {
  AuthenticatedUser,
  ImportSummary,
  assertDepotAccess,
  runImport,
  scopedDepotSet,
} from '@hydromart/platform';

import { ResellerExistsError } from '../../domain/errors';
import { IdentityPort } from '../ports/identity.port';
import { ProfileRepository } from '../ports/profile.repository';
import { CUSTOMER_TOKENS } from '../tokens';
import { AddressService } from './address.service';
import { ResellerService } from './reseller.service';
import { PinLocationError, pinFromRow } from '../../domain/pin-location';

export interface ImportCustomerRow {
  fullName: string;
  phone: string;
  /** Optional address; when addressLine is present, city is required. Province is taken if given. */
  addressLine?: string;
  city?: string;
  province?: string;
  /** Free-text landmark ("patokan") that reaches the courier via the order note. */
  landmark?: string;
  /** 2026-11-20: the address pin, as two numbers or a Google Maps link. */
  latitude?: number;
  longitude?: number;
  mapsLink?: string;
}

export interface ImportAddressRow {
  /** Names the customer; an account that is already ACTIVE is left alone. */
  phone: string;
  label?: string;
  recipientName: string;
  addressLine: string;
  city: string;
  province?: string;
  postalCode?: string;
  landmark?: string;
  latitude?: number;
  longitude?: number;
  mapsLink?: string;
}

export interface ImportResellerRow {
  fullName: string;
  phone: string;
  discountPct: number;
  monthlyTargetQty: number;
  /**
   * J11: the SOP flat price per gallon. Optional because not every network prices its agen
   * that way — but it was missing entirely, so a depot could bulk-load a hundred agen and
   * then had to open a hundred forms to price them.
   */
  flatGallonPriceIdr?: number;
  joinDate: string;
  note?: string;
}

const HELD_ELSEWHERE = 'Pelanggan ini sudah terdaftar di depot lain';

/**
 * Bulk import for depot staff: the customers and resellers a depot already serves.
 *
 * Identity always comes from auth-service, never from a local row — an imported
 * customer gets a PENDING account they claim themselves via the normal OTP signup with
 * the number the depot registered. The depot link lives in `favoriteDepotId`, not in
 * auth's `assignedDepotId`, which is staff depot scope and has no business in a
 * customer's token.
 */
@Injectable()
export class CustomerImportService {
  constructor(
    @Inject(CUSTOMER_TOKENS.IdentityPort) private readonly identity: IdentityPort,
    @Inject(CUSTOMER_TOKENS.ProfileRepository) private readonly profiles: ProfileRepository,
    private readonly addresses: AddressService,
    private readonly resellers: ResellerService,
  ) {}

  /**
   * §I: the buyer at a depot counter, resolved (or pre-registered) by phone number.
   *
   * The POS used to do this from the BROWSER by posting a one-row Excel import and then
   * sending the id to order-service, so any other client posting `/orders/walk-in` with a
   * phone and no customerId booked the sale against the anonymous sentinel and created
   * nobody. The orchestration belongs on the server, and this is the server half.
   *
   * Deliberately the same rules the import already follows: identity comes from
   * auth-service, and a favourite depot already recorded is left alone, so the last depot to
   * sell somebody water cannot claim them.
   */
  async resolveByPhone(
    phone: string,
    fullName: string | null,
    depotId?: string,
  ): Promise<{ customerId: string; status: 'created' | 'pending' | 'active' }> {
    /**
     * C9: a name the cashier did not type is not a name.
     *
     * The counter used to fall back to the phone number, so an account was created with
     * `fullName` set to "081234567890" — a string that then appeared as a person's name
     * everywhere a name is shown, on an account nobody verified and nobody consented to.
     * `fullName` is optional here, so the honest answer is to send nothing and let each
     * screen render its own "unnamed" state.
     *
     * Measured on production 2026-08-20 before changing it: 0 of 21 customers currently
     * carry a phone-shaped name, so this closes the path before it produced its first row
     * rather than after.
     */
    const named = fullName?.trim() || undefined;
    const { customerId, status } = await this.identity.preRegisterCustomer(phone, named);
    if (status !== 'active' && depotId) {
      await this.profiles.claimFavoriteDepotIfUnset(customerId, depotId);
    }
    return { customerId, status };
  }

  /**
   * F-023: false when ANOTHER depot already holds this customer.
   *
   * The import used to write its own depot over whatever was there. A sheet that happened to hold
   * depot B's numbers moved those people into depot A's directory, names and address books with
   * them, and depot B was told nothing.
   */
  private async claimFor(customerId: string, depotId: string): Promise<boolean> {
    if (await this.profiles.claimFavoriteDepotIfUnset(customerId, depotId)) return true;
    return (await this.profiles.findByCustomerId(customerId))?.favoriteDepotId === depotId;
  }

  async importCustomers(
    user: AuthenticatedUser,
    depotId: string,
    rows: readonly ImportCustomerRow[],
  ): Promise<ImportSummary> {
    // A depot-locked importer may only fill their own depot's directory.
    assertDepotAccess(user, depotId);

    return runImport(rows, async (row) => {
      // Read before anything is written, so a bad pin fails the row and creates nobody.
      const pin = pinFromRow(row);
      if (pin && (!row.addressLine || !row.city)) {
        throw new PinLocationError('Pin perlu alamat: isi kolom addressLine dan city juga.');
      }
      const { customerId, status } = await this.identity.preRegisterCustomer(
        row.phone,
        row.fullName,
      );
      // An already-verified account belongs to that person, not to the importing depot:
      // don't repoint their home depot or add addresses to their book.
      // Nor hand back the account's id (F-022): the depot has no business with it.
      if (status === 'active') {
        return { status: 'skipped', message: 'Nomor sudah punya akun aktif' };
      }

      if (!(await this.claimFor(customerId, depotId))) {
        return { status: 'skipped', message: HELD_ELSEWHERE };
      }

      if (row.addressLine) {
        /*
         * City only. The delivery-address form stopped asking for a province, and an
         * importer that still demands one refuses spreadsheets the app itself would never
         * have produced — a rule enforced in one place and abandoned in the other.
         *
         * A province in the file is still accepted and stored: migrating legacy data with
         * one is exactly what this endpoint is for.
         */
        if (!row.city) {
          throw new Error('kota wajib diisi bila alamat ditulis');
        }
        /*
         * CA-2-65: re-importing the same file added the address again, every time.
         *
         * Imports are re-run — a corrected column, a failed row somebody fixed, a file
         * sent twice — and the customer row itself is already guarded ("Nomor sudah punya
         * akun aktif"). The address was not, so the second run left the customer with two
         * identical "Rumah" entries and the checkout picker asking them to choose between
         * them. By the fourth run there were four.
         *
         * Matched on the address line and city, normalised, because that is what "the same
         * address" means to the person reading the list — not a row id the file never had.
         */
        const same = (a: string) => a.trim().toLowerCase().replace(/\s+/g, ' ');
        const existing = await this.addresses.list(customerId);
        const already = existing.find(
          (a) => same(a.addressLine) === same(row.addressLine!) && same(a.city) === same(row.city!),
        );
        if (!already) {
          await this.addresses.create(customerId, {
            label: 'Rumah',
            recipientName: row.fullName,
            phone: row.phone,
            addressLine: row.addressLine,
            city: row.city,
            province: row.province,
            notes: row.landmark,
            ...(pin ?? {}),
          });
        } else if (pin && already.latitude == null) {
          // A re-upload "now with pins" fills the pin the address never had; one it has stays.
          await this.addresses.update(customerId, already.id, pin);
          return { status: 'updated', id: customerId, message: 'Pin ditambahkan ke alamat yang sudah ada' };
        } else if (pin) {
          return {
            status: 'updated',
            id: customerId,
            message: 'Alamat sudah punya pin; pin di file tidak dipakai (ubah lewat koreksi pin)',
          };
        }
      }

      return { status: 'created', id: customerId };
    });
  }

  /**
   * Extra delivery addresses for customers a depot already holds - a second shop, a family
   * home - one row per address, the customer named by phone.
   *
   * The same rules the customer import follows, for the same reasons: an ACTIVE account
   * belongs to that person and is skipped, an address already in the book (same line and
   * city, normalised) is skipped so the file can be re-uploaded, and the per-customer address
   * cap fails the row instead of silently dropping it. The first address a customer gets
   * becomes their primary through the normal create path; this never promotes one.
   */
  async importAddresses(
    user: AuthenticatedUser,
    depotId: string,
    rows: readonly ImportAddressRow[],
  ): Promise<ImportSummary> {
    assertDepotAccess(user, depotId);
    const same = (a: string) => a.trim().toLowerCase().replace(/\s+/g, ' ');

    return runImport(rows, async (row) => {
      // Read before anything is written: a bad pin fails the row and pre-registers nobody.
      const pin = pinFromRow(row);
      const { customerId, status } = await this.identity.preRegisterCustomer(row.phone);
      if (status === 'active') {
        return { status: 'skipped', message: 'Nomor sudah punya akun aktif' };
      }
      // F-023: the same rule as the customer import, or this file writes in another depot's book.
      const home = (await this.profiles.findByCustomerId(customerId))?.favoriteDepotId;
      if (home && home !== depotId) return { status: 'skipped', message: HELD_ELSEWHERE };
      const existing = await this.addresses.list(customerId);
      const already = existing.find(
        (a) => same(a.addressLine) === same(row.addressLine) && same(a.city) === same(row.city),
      );
      if (already) {
        // A re-upload "now with pins" fills the pin the address never had; one it has stays.
        if (pin && already.latitude == null) {
          await this.addresses.update(customerId, already.id, pin);
          return { status: 'updated', id: already.id, message: 'Pin ditambahkan ke alamat yang sudah ada' };
        }
        return {
          status: 'skipped',
          id: customerId,
          message: pin
            ? 'Alamat ini sudah ada dan sudah punya pin; pin di file tidak dipakai'
            : 'Alamat ini sudah ada',
        };
      }
      const created = await this.addresses.create(customerId, {
        label: row.label?.trim() || 'Rumah',
        recipientName: row.recipientName,
        phone: row.phone,
        addressLine: row.addressLine,
        city: row.city,
        province: row.province,
        postalCode: row.postalCode,
        notes: row.landmark,
        ...(pin ?? {}),
      });
      return { status: 'created', id: created.id };
    });
  }

  async importResellers(
    user: AuthenticatedUser,
    homeDepotId: string,
    rows: readonly ImportResellerRow[],
  ): Promise<ImportSummary> {
    assertDepotAccess(user, homeDepotId);

    return runImport(rows, async (row) => {
      // A reseller hangs off a customer identity, so resolve (or pre-register) the
      // phone first — same claim-it-yourself rule as a plain customer import.
      const { customerId } = await this.identity.preRegisterCustomer(row.phone, row.fullName);
      // F-023: a sheet may not make another depot's customer this depot's agen. Whoever may act for
      // both depots can, and an agen already on the registry is a correction, which `update` judges.
      const home = (await this.profiles.findByCustomerId(customerId))?.favoriteDepotId;
      const reach = scopedDepotSet(user);
      if (home && home !== homeDepotId && reach && !reach.includes(home)) {
        if (!(await this.resellers.findMy(customerId))) {
          return { status: 'skipped', message: HELD_ELSEWHERE };
        }
      }
      try {
        const reseller = await this.resellers.register(user, {
          customerId,
          homeDepotId,
          monthlyTargetQty: row.monthlyTargetQty,
          discountPct: row.discountPct,
          flatGallonPriceIdr: row.flatGallonPriceIdr,
          joinDate: new Date(row.joinDate),
          note: row.note,
        });
        return { status: 'created', id: reseller.customerId };
      } catch (err) {
        /**
         * J11: an agen already on the registry is a CORRECTION, not a duplicate.
         *
         * This used to classify ResellerExistsError as "skipped" and throw the row away.
         * Bulk import is how a depot onboards its agen, so the second file anybody sends
         * is a correction — and this is a money path: `discountPct` and
         * `flatGallonPriceIdr` are what the agen is charged at the till. A re-import that
         * reports "skipped" and changes nothing is the worst possible answer, because it
         * looks like it worked.
         *
         * `joinDate` is deliberately NOT re-written: when they joined is a fact about the
         * past, and a sheet re-typed months later should not be able to move it.
         */
        if (!(err instanceof ResellerExistsError)) throw err;
        const updated = await this.resellers.update(user, customerId, {
          homeDepotId,
          monthlyTargetQty: row.monthlyTargetQty,
          discountPct: row.discountPct,
          flatGallonPriceIdr: row.flatGallonPriceIdr,
          note: row.note,
        });
        return { status: 'updated', id: updated.customerId };
      }
    });
  }
}
