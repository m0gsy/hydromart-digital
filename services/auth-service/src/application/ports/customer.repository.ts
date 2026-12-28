import { Customer } from '../../domain/customer/customer.entity';
import { Role } from '../../domain/customer/role.enum';

export interface CreateCustomerData {
  phone: string;
  email: string | null;
  fullName: string | null;
  role: Role;
  assignedDepotId?: string | null;
  vehicleType?: string | null;
  plateNumber?: string | null;
  /** HD-8: campaign codes, self-registration only. Written once, never read back here. */
  firstSource?: string | null;
  lastSource?: string | null;
}

/**
 * Persistence port for the identity aggregate. The application layer depends only
 * on this interface; a Prisma adapter implements it in the infrastructure layer.
 */
export interface CustomerRepository {
  findById(id: string): Promise<Customer | null>;
  /** Resolve many ids at once (reseller-name display). Missing ids are simply absent. */
  findByIds(ids: string[]): Promise<Customer[]>;
  findByPhone(phone: string): Promise<Customer | null>;
  findByEmail(email: string): Promise<Customer | null>;
  findByGoogleSub(googleSub: string): Promise<Customer | null>;
  create(data: CreateCustomerData): Promise<Customer>;
  /** Persist mutations made to an existing aggregate. */
  save(customer: Customer): Promise<Customer>;
  /**
   * Move the login identity from one number to another, and write nothing else. Null when the account no
   * longer has the number `from`, or is deleted: somebody else changed it since it was read. `save` writes
   * the whole row, so a suspension or a role change made in between would be undone by it.
   */
  movePhone(id: string, from: string, to: string): Promise<Customer | null>;
  /**
   * Staff directory (PRD Module 7): non-customer accounts, newest first, paginated.
   * Excludes DELETED accounts; filters to one role when given.
   */
  listStaff(
    page: number,
    limit: number,
    role?: Role,
    depotId?: string,
    /** Case-insensitive substring matched against name or phone (audit F-12). */
    search?: string,
  ): Promise<{ items: Customer[]; total: number }>;
  /**
   * HQ metric: count of end-customer (role CUSTOMER, non-DELETED) accounts created
   * in the optional [from, to] window. Both bounds inclusive-of-start / exclusive-of-end.
   */
  countCustomersCreated(from?: Date, to?: Date): Promise<number>;
  /**
   * Close a staff login for good, refusing if it would remove the last ACTIVE super admin.
   *
   * B-4: the check and the write are ONE transaction with every active super-admin row
   * locked, because as two separate steps they raced — two concurrent deletes both read
   * "there are two of us", both passed, and `staffDelete` is SUPER_ADMIN-only, so a system
   * with no super admin cannot be repaired through the API at all.
   *
   * ACTIVE, not "not DELETED": a SUSPENDED super admin cannot sign in, so counting them as
   * cover meant deleting the only one who could.
   */
  markDeletedGuardingLastSuperAdmin(
    customerId: string,
  ): Promise<'deleted' | 'last-super-admin' | 'not-found'>;
  /**
   * Switch a SUPER_ADMIN login off, refusing if it is the last ACTIVE one — the same guard
   * as deletion, which disabling had been walking around: a suspended last super admin is
   * as unrecoverable as a deleted one, because every repair route is SUPER_ADMIN-only.
   * Check and write share one transaction with every active super admin locked.
   */
  suspendGuardingLastSuperAdmin(
    customerId: string,
  ): Promise<'suspended' | 'last-super-admin' | 'not-found'>;
}
