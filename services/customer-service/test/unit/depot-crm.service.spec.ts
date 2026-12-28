import { NotFoundException } from '@nestjs/common';
import { RegionLookup } from '../../src/infrastructure/geo/region-lookup';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { DEFAULT_MAX_ROWS } from '@hydromart/platform';

import { Prisma } from '../../prisma/generated/client';
import { DepotCrmService } from '../../src/application/services/depot-crm.service';
import {
  DepotCrmRepository,
  DepotCustomerQuery,
  DepotCustomerRow,
} from '../../src/application/ports/depot-crm.repository';
import { DepotCrmPrismaRepository } from '../../src/infrastructure/prisma/depot-crm.prisma.repository';
import { DepotCustomerQueryDto } from '../../src/modules/dto/depot-crm.dto';
import { DepotCustomerOrderStats, OrderCrmPort } from '../../src/application/ports/order-crm.port';
import { AddressRecord, AddressRepository } from '../../src/application/ports/address.repository';
import {
  CustomerProfileRecord,
  ProfileRepository,
} from '../../src/application/ports/profile.repository';
import { CustomerIdentity, IdentityPort } from '../../src/application/ports/identity.port';

// Minimal fake: findIdsByDepot + listDepotCustomers are exercised here. `asked` records
// the query object, because W9 is about what reaches the DATABASE, not about what comes back.
class FakeDepotCrmRepository implements DepotCrmRepository {
  byDepot = new Map<string, string[]>();
  rows: DepotCustomerRow[] = [];
  asked: DepotCustomerQuery[] = [];
  async listDepotCustomers(
    _depotId: string,
    query: DepotCustomerQuery = {},
  ): Promise<DepotCustomerRow[]> {
    this.asked.push(query);
    // Models the statement, not a fixed array: W9 moved the WHERE into SQL, so a fake that
    // ignores `q`/`qMatchedIds` would let any query at all pass these assertions.
    const { q, qMatchedIds = [] } = query;
    if (!q) return this.rows;
    const needle = q.toLowerCase();
    return this.rows.filter(
      (r) =>
        qMatchedIds.includes(r.customerId) ||
        (r.fullName?.toLowerCase().includes(needle) ?? false) ||
        (r.phone?.toLowerCase().includes(needle) ?? false),
    );
  }
  async findIdsByDepot(depotId: string): Promise<string[]> {
    return this.byDepot.get(depotId) ?? [];
  }
  async findIdsByDepotPage(depotId: string, after: string | undefined, limit: number): Promise<string[]> {
    const all = [...(this.byDepot.get(depotId) ?? [])].sort();
    return all.filter((id) => !after || id > after).slice(0, limit);
  }
}

/** auth-service stand-in. Empty by default = the fail-soft path (no account names). */
class FakeIdentity implements IdentityPort {
  restricted = new Set<string>();
  async restrictedAmong(ids: string[]): Promise<Set<string>> {
    return new Set(ids.filter((id) => this.restricted.has(id)));
  }
  async getAccountOwners(ids: string[]) {
    return this.getCustomerNames(ids);
  }
  names = new Map<string, CustomerIdentity>();
  asked: string[][] = [];
  preRegisterCustomer = jest.fn();
  customerIdByPhone = jest.fn();
  async getCustomerNames(ids: string[]): Promise<Map<string, CustomerIdentity>> {
    this.asked.push(ids);
    return this.names;
  }
}

describe('DepotCrmService.listCustomerIdsByDepot', () => {
  it('returns only the ids whose favourite depot matches', async () => {
    const repo = new FakeDepotCrmRepository();
    repo.byDepot.set('depot-a', ['c1', 'c2']);
    repo.byDepot.set('depot-b', ['c3']);
    const service = new DepotCrmService(
      repo,
      {} as never,
      {} as never,
      {} as never,
      { gallonsByCustomer: async () => null } as never,
      new FakeIdentity(),
      {} as never,
    );

    expect(await service.listCustomerIdsByDepot('depot-a')).toEqual(['c1', 'c2']);
    expect(await service.listCustomerIdsByDepot('depot-b')).toEqual(['c3']);
    expect(await service.listCustomerIdsByDepot('depot-unknown')).toEqual([]);
  });
});

describe('DepotCrmService.getCrmDashboard', () => {
  const config = { crmThresholds: { newDays: 30, activeDays: 30, followUpDays: 60 } } as never;
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

  function serviceWithStats(
    stats: DepotCustomerOrderStats[],
    identity: IdentityPort = new FakeIdentity(),
  ): DepotCrmService {
    const orderCrm: OrderCrmPort = {
      depotCustomerStats: async () => stats,
      customerOrders: async () => [],
    };
    return new DepotCrmService(
      new FakeDepotCrmRepository(),
      {} as never,
      {} as never,
      orderCrm,
      { gallonsByCustomer: async () => null } as never,
      identity,
      config,
    );
  }

  // F-019: still served and still counted, but not on the list of who to call. When nobody can say
  // who that is, the list fails instead of naming them.
  it('leaves a customer who restricts processing off the follow-ups', async () => {
    const lapsed = (customerId: string) => ({
      customerId,
      name: customerId,
      phone: '1',
      orderCount: 2,
      totalSpent: 1,
      firstOrderAt: daysAgo(300),
      lastOrderAt: daysAgo(70),
    });
    const identity = new FakeIdentity();
    identity.restricted.add('limited');
    const d = await serviceWithStats([lapsed('limited'), lapsed('open')], identity).getCrmDashboard('depot-a');
    expect(d.followUps.map((f) => f.customerId)).toEqual(['open']);
    expect(d.counts.total).toBe(2);

    identity.restrictedAmong = async () => Promise.reject(new Error('auth down'));
    await expect(serviceWithStats([lapsed('open')], identity).getCrmDashboard('depot-a')).rejects.toThrow(
      'auth down',
    );
  });

  it('counts segments, repeat rate, and overdue follow-ups (most-overdue first)', async () => {
    const service = serviceWithStats([
      {
        customerId: 'baru',
        name: 'B',
        phone: '1',
        orderCount: 1,
        totalSpent: 50_000,
        firstOrderAt: daysAgo(5),
        lastOrderAt: daysAgo(5),
      },
      {
        customerId: 'aktif',
        name: 'A',
        phone: '2',
        orderCount: 4,
        totalSpent: 200_000,
        firstOrderAt: daysAgo(200),
        lastOrderAt: daysAgo(10),
      },
      {
        customerId: 'lapse',
        name: 'L',
        phone: '3',
        orderCount: 2,
        totalSpent: 90_000,
        firstOrderAt: daysAgo(300),
        lastOrderAt: daysAgo(70),
      },
      {
        customerId: 'gone',
        name: 'G',
        phone: '4',
        orderCount: 1,
        totalSpent: 30_000,
        firstOrderAt: daysAgo(400),
        lastOrderAt: daysAgo(120),
      },
    ]);

    const d = await service.getCrmDashboard('depot-a');

    expect(d.counts).toEqual({ baru: 1, aktif: 1, inactive: 2, total: 4 });
    expect(d.repeatRatePct).toBe(50); // aktif(4) + lapse(2) have >1 order
    expect(d.followUps.map((f) => f.customerId)).toEqual(['gone', 'lapse']); // 120d before 70d
  });

  it('empty stats → zeroed dashboard', async () => {
    const d = await serviceWithStats([]).getCrmDashboard('depot-a');
    expect(d).toEqual({
      counts: { baru: 0, aktif: 0, inactive: 0, total: 0 },
      repeatRatePct: 0,
      followUps: [],
    });
  });
});

describe('DepotCrmService directory search reaches the identity the screen shows', () => {
  /*
   * The regression this pins: W9 moved the search into SQL, and that SQL can only see this
   * database — `addresses.recipientName` and `addresses.phone`. But the row rendered to the
   * operator has its name and phone OVERWRITTEN with the account's own, which auth-service
   * owns. So the console displayed one phone and searched a different one: the operator read
   * an account number off the list, typed it back, and got nothing. Ordinary whenever the
   * recipient is a household or an office.
   */
  const row = {
    customerId: 'c1',
    fullName: 'Rumah Budi',
    phone: '+62811-ADDRESS',
  };
  const noOrders: OrderCrmPort = {
    depotCustomerStats: async () => [],
    customerOrders: async () => [],
  };

  function build(identity: FakeIdentity, seed = true) {
    const repo = new FakeDepotCrmRepository();
    if (seed) {
      repo.byDepot.set('depot-a', ['c1']);
      repo.rows = [row];
    }
    return new DepotCrmService(
      repo,
      {} as never,
      {} as never,
      noOrders,
      { gallonsByCustomer: async () => null } as never,
      identity,
      {} as never,
    );
  }

  function withAccount(): FakeIdentity {
    const identity = new FakeIdentity();
    identity.names.set('c1', { fullName: 'Budi Santoso', phone: '+62899-ACCOUNT' });
    return identity;
  }

  it('finds a customer by the ACCOUNT phone the list is showing, not the address phone', async () => {
    const rows = await build(withAccount()).listDepotCustomers('depot-a', '899-ACCOUNT');
    expect(rows.map((r) => r.id)).toEqual(['c1']);
  });

  it('finds them by account name too', async () => {
    expect(
      (await build(withAccount()).listDepotCustomers('depot-a', 'Santoso')).map((r) => r.id),
    ).toEqual(['c1']);
  });

  it('still matches what this database holds, so the SQL path is not bypassed', async () => {
    expect(
      (await build(withAccount()).listDepotCustomers('depot-a', 'ADDRESS')).map((r) => r.id),
    ).toEqual(['c1']);
  });

  it('a needle that matches neither identity returns nothing', async () => {
    expect(await build(withAccount()).listDepotCustomers('depot-a', 'zzz')).toHaveLength(0);
  });

  it('asks auth-service only when there is a needle', async () => {
    const identity = withAccount();
    await build(identity).listDepotCustomers('depot-a');
    // One call: the decoration pass over the page. The search pass must not have run.
    expect(identity.asked).toHaveLength(1);
  });

  it('a depot with no members short-circuits before asking auth-service', async () => {
    expect(
      await build(withAccount(), false).listDepotCustomers('depot-empty', 'budi'),
    ).toHaveLength(0);
  });

  it('a PENDING account with no name and no phone matches nothing and throws nothing', async () => {
    // Both identity fields are documented as nullable on a PENDING account — the state
    // every pre-registered customer sits in until their first OTP. The needle must simply
    // not match them, rather than reading `undefined.toLowerCase()`.
    const identity = new FakeIdentity();
    identity.names.set('c1', { fullName: null, phone: null });
    expect(await build(identity).listDepotCustomers('depot-a', 'Santoso')).toHaveLength(0);
  });

  it('an auth-service that answers with nothing narrows the search instead of failing it', async () => {
    // Its real degraded mode. IdentityHttpAdapter swallows a failed batch and returns what
    // it has, so "unreachable" arrives here as an EMPTY map, never as a throw. A directory
    // that cannot decorate is still a directory, and a 500 on a search box is worse than
    // matching on fewer columns.
    const rows = await build(new FakeIdentity()).listDepotCustomers('depot-a', 'ADDRESS');
    expect(rows.map((r) => r.id)).toEqual(['c1']);
  });
});

describe('DepotCrmService.listDepotCustomers', () => {
  const config = { crmThresholds: { newDays: 30, activeDays: 30, followUpDays: 60 } } as never;
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
  const row = (customerId: string): DepotCustomerRow => ({
    customerId,
    fullName: `name-${customerId}`,
    phone: `phone-${customerId}`,
  });

  function service(
    rows: DepotCustomerRow[],
    stats: DepotCustomerOrderStats[],
    identity: IdentityPort = new FakeIdentity(),
    subscribers: string[] | null = null,
    repo: FakeDepotCrmRepository = new FakeDepotCrmRepository(),
  ): DepotCrmService {
    repo.rows = rows;
    const orderCrm: OrderCrmPort = {
      depotCustomerStats: async () => stats,
      customerOrders: async () => [],
    };
    const depotProfile = { subscriberIds: async () => subscribers, geo: async () => null };
    return new DepotCrmService(
      repo,
      {} as never,
      {} as never,
      orderCrm,
      { gallonsByCustomer: async () => null } as never,
      identity,
      config,
      depotProfile as never,
      { bandFor: async () => null } as never,
    );
  }

  it('merges order stats onto rows that have them, and nulls the rest', async () => {
    const fiveDaysAgo = daysAgo(5);
    const svc = service(
      [row('c1'), row('c2')],
      [
        {
          customerId: 'c1',
          name: 'n',
          phone: 'p',
          orderCount: 3,
          totalSpent: 90_000,
          firstOrderAt: fiveDaysAgo,
          lastOrderAt: fiveDaysAgo,
        },
      ],
    );

    const [withStats, without] = await svc.listDepotCustomers('depot-a');

    // c1 gets its aggregate + a computed segment (first order 5d ago → BARU).
    expect(withStats).toMatchObject({
      id: 'c1',
      orderCount: 3,
      segment: 'BARU',
      gallonsOnLoan: null,
      depositHeldIdr: null,
      isSubscriber: null,
    });
    expect(withStats!.lastOrderAt).toBe(fiveDaysAgo.toISOString());
    // c2 has no matching stats row → order aggregates null, segment null.
    expect(without).toMatchObject({ id: 'c2', orderCount: null, lastOrderAt: null, segment: null });
  });

  /*
   * S2. The directory asks ONCE for the whole set rather than once per row — and null still
   * means "depot-service went quiet", which is not the same sentence as "not a subscriber".
   */
  it('flags subscribers across the directory from one read', async () => {
    const rows = await service([row('c1'), row('c2')], [], new FakeIdentity(), [
      'c2',
    ]).listDepotCustomers('depot-a');
    expect(rows.map((r) => [r.id, r.isSubscriber])).toEqual([
      ['c1', false],
      ['c2', true],
    ]);
  });

  it('empty stats → every row is order-less (all null)', async () => {
    const [only] = await service([row('c9')], []).listDepotCustomers('depot-a');
    expect(only).toMatchObject({ id: 'c9', orderCount: null, lastOrderAt: null, segment: null });
  });

  it('shows the ACCOUNT name, not the primary address recipient', async () => {
    const identity = new FakeIdentity();
    identity.names.set('c1', { fullName: 'Budi Santoso', phone: '0811' });
    const [only] = await service([row('c1')], [], identity).listDepotCustomers('depot-a');
    expect(only).toMatchObject({ id: 'c1', fullName: 'Budi Santoso', phone: '0811' });
    expect(identity.asked).toEqual([['c1']]);
  });

  it('a customer with no saved address still lists under their account name', async () => {
    // The old SQL read the name off the primary address, so this customer was "Tanpa nama".
    const identity = new FakeIdentity();
    identity.names.set('c2', { fullName: 'Siti', phone: '0822' });
    const nameless: DepotCustomerRow = {
      customerId: 'c2',
      fullName: null,
      phone: null,
    };
    const [only] = await service([nameless], [], identity).listDepotCustomers('depot-a');
    expect(only).toMatchObject({ fullName: 'Siti', phone: '0822' });
  });

  it('auth-service silent → keeps the address name rather than blanking the row', async () => {
    const [only] = await service([row('c3')], []).listDepotCustomers('depot-a');
    expect(only).toMatchObject({ fullName: 'name-c3', phone: 'phone-c3' });
  });

  /*
   * W9. Searching used to be a pass over the whole depot AFTER it had been read and
   * enriched, so one keystroke cost the size of the directory. Both halves of the needle
   * now travel to the query: the text (matched in SQL against the primary address name and
   * phone) and the ids whose ORDER-SNAPSHOT name/phone matched, which is the only place
   * order-service's names exist at all.
   *
   * What deliberately no longer narrows here is the auth-service account name: it is not in
   * this database and there is no endpoint to search it, so it can only be overlaid onto a
   * page the query has already chosen.
   */
  it('sends the needle to the query instead of filtering the depot after reading it', async () => {
    const repo = new FakeDepotCrmRepository();
    const stats: DepotCustomerOrderStats[] = [
      {
        customerId: 'c-sari',
        name: 'Sari',
        phone: '+62899',
        orderCount: 1,
        totalSpent: 1000,
        firstOrderAt: null,
        lastOrderAt: null,
      },
      {
        customerId: 'c-agus',
        name: 'Agus',
        phone: '+62888',
        orderCount: 1,
        totalSpent: 1000,
        firstOrderAt: null,
        lastOrderAt: null,
      },
    ];
    await service([row('c1')], stats, new FakeIdentity(), null, repo).listDepotCustomers(
      'depot-a',
      ' sArI ',
    );

    expect(repo.asked[0]).toMatchObject({ q: 'sArI', qMatchedIds: ['c-sari'] });
    // Membership is the union of all three sources, so every orderer still reaches the CTE.
    expect(repo.asked[0]!.orderedIds).toEqual(['c-sari', 'c-agus']);
  });

  // The query returns the orderers now, but their name is not in this database at all: no
  // account, no address, only order-service's snapshot. Third fallback, and the last one.
  it('falls back to the order snapshot for someone who has only ever ordered here', async () => {
    const nameless: DepotCustomerRow = {
      customerId: 'c-orderer',
      fullName: null,
      phone: null,
    };
    const [only] = await service(
      [nameless],
      [
        {
          customerId: 'c-orderer',
          name: 'Sari',
          phone: '+62822',
          orderCount: 1,
          totalSpent: 1000,
          firstOrderAt: null,
          lastOrderAt: null,
        },
      ],
    ).listDepotCustomers('depot-a');
    expect(only).toMatchObject({ id: 'c-orderer', fullName: 'Sari', phone: '+62822' });
  });

  it('a blank needle is no needle — it must not reach the query as an empty ILIKE', async () => {
    const repo = new FakeDepotCrmRepository();
    await service([row('c1')], [], new FakeIdentity(), null, repo).listDepotCustomers(
      'depot-a',
      '   ',
    );
    expect(repo.asked[0]!.q).toBeUndefined();
    expect(repo.asked[0]!.qMatchedIds).toEqual([]);
  });

  /*
   * The bound is what W9 is actually about: this list had none at all. The service turns the
   * page number into an OFFSET the DATABASE applies; it does not read the depot and slice.
   */
  it('turns page/limit into the query bound, and defaults to the platform ceiling', async () => {
    const repo = new FakeDepotCrmRepository();
    const svc = service([row('c1')], [], new FakeIdentity(), null, repo);

    await svc.listDepotCustomers('depot-a', undefined, 3, 20);
    expect(repo.asked[0]).toMatchObject({ limit: 20, offset: 40 });

    await svc.listDepotCustomers('depot-a');
    expect(repo.asked[1]).toMatchObject({ limit: DEFAULT_MAX_ROWS, offset: 0 });
  });
});

/*
 * W9. `$queryRaw` never reaches the Prisma query-bounds middleware: that middleware returns
 * early for anything whose action is not `findMany` (packages/platform/src/nest/query-bounds.ts),
 * so the 500-row ceiling every other read in this service inherits did NOT apply to this one.
 * Measured against the middleware's own first line, not assumed from the comment above it.
 */
describe('DepotCrmPrismaRepository paging and search reach the SQL', () => {
  function capturing(): { repo: DepotCrmPrismaRepository; sql: () => Prisma.Sql } {
    let captured: Prisma.Sql | undefined;
    const $queryRaw = jest.fn(async (q: Prisma.Sql) => {
      captured = q;
      return [];
    });
    return {
      repo: new DepotCrmPrismaRepository({ $queryRaw } as never),
      sql: () => captured as Prisma.Sql,
    };
  }

  it('bounds the read with a parameterised LIMIT/OFFSET', async () => {
    const { repo, sql } = capturing();
    await repo.listDepotCustomers('depot-1', { limit: 25, offset: 50 });
    expect(sql().text).toMatch(/LIMIT \$\d+ OFFSET \$\d+/);
    expect(sql().values).toEqual(expect.arrayContaining([25, 50]));
  });

  it('orders by a key that ENDS with the id, so no row repeats or vanishes between pages', async () => {
    // The keyset rule this repo already wrote down: packages/platform/src/domain/keyset.ts.
    // Ordering by recipientName alone lets two customers who share a name swap places
    // between two queries — one is then listed twice and the other never.
    const { repo, sql } = capturing();
    await repo.listDepotCustomers('depot-1');
    expect(sql().text).toMatch(/ORDER BY[\s\S]*"customerId" ASC/);
  });

  it('bounds a caller that asked for no page at all', async () => {
    const { repo, sql } = capturing();
    await repo.listDepotCustomers('depot-1');
    expect(sql().values).toEqual(expect.arrayContaining([DEFAULT_MAX_ROWS, 0]));
  });

  it('matches q in SQL as a BOUND value — a quote in the needle cannot reach the statement', async () => {
    const { repo, sql } = capturing();
    const needle = `O'Brien'; DROP TABLE "addresses"; --`;
    await repo.listDepotCustomers('depot-1', { q: needle });
    expect(sql().text).toContain('ILIKE');
    expect(sql().text).not.toContain('DROP TABLE');
    expect(sql().text).not.toContain("O'Brien");
    expect(sql().values).toContain(`%${needle}%`);
  });

  it('leaves the search clause off entirely when nothing was searched for', async () => {
    const { repo, sql } = capturing();
    await repo.listDepotCustomers('depot-1');
    expect(sql().text).not.toContain('ILIKE');
  });

  it('joins the orderers in as the third membership source', async () => {
    let captured: Prisma.Sql | undefined;
    const $queryRaw = jest.fn(async (q: Prisma.Sql) => {
      captured = q;
      return [{ customerId: 'c1', fullName: 'Budi', phone: '+62800' }];
    });
    const repo = new DepotCrmPrismaRepository({ $queryRaw } as never);
    const out = await repo.listDepotCustomers('depot-1', {
      orderedIds: ['c-orderer'],
      q: 'x',
      qMatchedIds: ['c-orderer'],
    });
    expect(out[0]).not.toHaveProperty('membershipTier');
    expect(captured!.text).toContain('unnest');
    expect(captured!.values).toEqual(expect.arrayContaining([['c-orderer']]));
  });
});

describe('DepotCustomerQueryDto bounds the page it will accept', () => {
  const depotId = '11111111-1111-4111-8111-111111111111';
  const errors = (over: Record<string, unknown>) =>
    validateSync(plainToInstance(DepotCustomerQueryDto, { depotId, ...over })).map(
      (e) => e.property,
    );

  it('refuses a limit past the ceiling rather than letting it reach the database', () => {
    expect(errors({ limit: 100_000 })).toEqual(['limit']);
    expect(errors({ limit: 0 })).toEqual(['limit']);
    expect(errors({ page: 0 })).toEqual(['page']);
    expect(errors({})).toEqual([]);
  });

  it('coerces the strings a query string actually carries', () => {
    const dto = plainToInstance(DepotCustomerQueryDto, { depotId, page: '3', limit: '50' });
    expect([dto.page, dto.limit]).toEqual([3, 50]);
    expect(validateSync(dto)).toEqual([]);
  });
});

describe('DepotCrmService.getDepotDetail', () => {
  const addr = (over: Partial<AddressRecord>): AddressRecord => ({
    id: 'a1',
    customerId: 'c1',
    label: 'Home',
    recipientName: 'Recipient',
    phone: '0812',
    addressLine: 'Jl. Air 1',
    city: 'Bandung',
    province: 'Jabar',
    postalCode: null,
    latitude: -6.9,
    longitude: 107.6,
    notes: null,
    isPrimary: false,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...over,
  });

  /** Everything the detail screen reads cross-service; each defaults to "nothing known". */
  interface Wired {
    stats?: DepotCustomerOrderStats[];
    gallons?:
      | {
          customerId: string;
          gallonsOnLoan: number;
          depositHeldIdr: number;
          overdueGallons?: number;
          oldestIssuedAt?: string | null;
        }[]
      | null;
    ledger?: {
      id: string;
      type: 'ISSUE' | 'RETURN';
      quantity: number;
      amountIdr: number;
      at: string;
    }[];
    orders?: {
      id: string;
      orderNumber: string;
      status: string;
      totalIdr: number;
      placedAt: string;
    }[];
    /** S2. Undefined = the port is not wired at all, which is what it was before. */
    subscribers?: string[] | null;
    geo?: {
      lat: number;
      lng: number;
      serviceRadiusKm: number;
      serviceArea?: { lat: number; lng: number }[][] | null;
    } | null;
    churn?: 'LOW' | 'MEDIUM' | 'HIGH' | null;
  }

  function service(
    profile: CustomerProfileRecord | null,
    addresses: AddressRecord[],
    identity: IdentityPort = new FakeIdentity(),
    wired: Wired = {},
  ): DepotCrmService {
    const profiles: ProfileRepository = {
      findByCustomerId: async () => profile,
    } as unknown as ProfileRepository;
    const addressRepo: AddressRepository = {
      listByCustomer: async () => addresses,
    } as unknown as AddressRepository;
    const orderCrm: OrderCrmPort = {
      depotCustomerStats: async () => wired.stats ?? [],
      customerOrders: async () => wired.orders ?? [],
    };
    const depotLedger = {
      gallonsByCustomer: async () => (wired.gallons === undefined ? null : wired.gallons),
      customerLedger: async () => wired.ledger ?? [],
    };
    const depotProfile = {
      subscriberIds: async () => (wired.subscribers === undefined ? null : wired.subscribers),
      geo: async () => (wired.geo === undefined ? null : wired.geo),
    };
    const churn = { bandFor: async () => (wired.churn === undefined ? null : wired.churn) };
    return new DepotCrmService(
      new FakeDepotCrmRepository(),
      addressRepo,
      profiles,
      orderCrm,
      depotLedger as never,
      identity,
      {} as never,
      depotProfile as never,
      churn as never,
    );
  }

  const profile = (): CustomerProfileRecord => ({
    customerId: 'c1',
    pointBalance: 0,
    // Belongs to the depot the card is being read at — AUTHZ-A7 refuses a customer who
    // does not, so every mapping test below states the membership it relies on.
    favoriteDepotId: 'depot-a',
    birthdate: null,
    lastBirthdayRewardYear: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  });

  /*
   * AUTHZ-A7. The card answered for ANY customer id at any depot the caller runs: full
   * name, phone, and the complete address book — home, office, everywhere they take
   * delivery — of somebody who has never dealt with that depot. The id is not a secret;
   * every depot's own directory hands them out.
   *
   * Belonging to a depot is one of two things, and both are already read here: the
   * customer's favourite depot IS this depot, or they have ordered from it.
   */
  describe('a customer who has nothing to do with this depot', () => {
    it('is not found, and no address book comes back with the refusal', async () => {
      const svc = service(profile(), [addr({ id: 'a1', isPrimary: true })]);
      await expect(svc.getDepotDetail('c1', 'depot-lain')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('is served when they have ordered there, even with no favourite depot set', async () => {
      const svc = service(null, [], new FakeIdentity(), {
        stats: [
          {
            customerId: 'c1',
            name: 'n',
            phone: 'p',
            orderCount: 1,
            totalSpent: 1,
            firstOrderAt: null,
            lastOrderAt: null,
          },
        ],
      });
      await expect(svc.getDepotDetail('c1', 'depot-a')).resolves.toMatchObject({
        profile: { id: 'c1' },
      });
    });
  });

  it('takes name/phone from the PRIMARY address and maps every address', async () => {
    const svc = service(profile(), [
      addr({ id: 'a1', isPrimary: false, recipientName: 'Secondary', phone: '0001' }),
      addr({ id: 'a2', isPrimary: true, recipientName: 'Primary', phone: '0002' }),
    ]);

    const d = await svc.getDepotDetail('c1', 'depot-a');

    expect(d.profile).toMatchObject({
      id: 'c1',
      fullName: 'Primary',
      phone: '0002',
      isSubscriber: null,
      orderCount: null,
      churnRisk: null,
    });
    expect(d.addresses).toHaveLength(2);
    expect(d.addresses[0]).toMatchObject({
      id: 'a1',
      inRadius: null,
      distanceKm: null,
      isPrimary: false,
    });
    expect(d.depositLedger).toEqual([]);
    expect(d.recentOrders).toEqual([]);
  });

  it('falls back to the first address when none is primary', async () => {
    const svc = service(profile(), [
      addr({ recipientName: 'First', phone: '0009' }),
    ]);
    const d = await svc.getDepotDetail('c1', 'depot-a');
    expect(d.profile).toMatchObject({
      fullName: 'First',
      phone: '0009',
    });
  });

  it('no profile + no addresses → null name/phone', async () => {
    // Known to the depot through their orders rather than a profile — see AUTHZ-A7 above.
    const d = await service(null, [], new FakeIdentity(), {
      stats: [
        {
          customerId: 'c1',
          name: null,
          phone: null,
          orderCount: 1,
          totalSpent: 1,
          firstOrderAt: null,
          lastOrderAt: null,
        },
      ],
    }).getDepotDetail('c1', 'depot-a');
    expect(d.profile).toMatchObject({
      fullName: null,
      phone: null,
    });
    expect(d.addresses).toEqual([]);
  });

  it('fills the cross-service numbers, the ledger and the recent orders', async () => {
    const svc = service(profile(), [], new FakeIdentity(), {
      stats: [
        {
          customerId: 'c1',
          name: 'n',
          phone: 'p',
          orderCount: 3,
          totalSpent: 90_000.4,
          firstOrderAt: null,
          lastOrderAt: null,
        },
        {
          customerId: 'other',
          name: null,
          phone: null,
          orderCount: 9,
          totalSpent: 1,
          firstOrderAt: null,
          lastOrderAt: null,
        },
      ],
      gallons: [
        { customerId: 'c1', gallonsOnLoan: 2, depositHeldIdr: 40_000 },
        { customerId: 'other', gallonsOnLoan: 7, depositHeldIdr: 1 },
      ],
      ledger: [
        { id: 'l1', type: 'ISSUE', quantity: 2, amountIdr: 40_000, at: '2026-08-01T00:00:00.000Z' },
      ],
      orders: [
        {
          id: 'o1',
          orderNumber: 'HM-1',
          status: 'COMPLETED',
          totalIdr: 50_000,
          placedAt: '2026-08-02T00:00:00.000Z',
        },
      ],
    });

    const d = await svc.getDepotDetail('c1', 'depot-a');

    // Rounded, and the other customer's row is not the one that lands here.
    expect(d.profile).toMatchObject({
      orderCount: 3,
      totalSpentIdr: 90_000,
      gallonsOnLoan: 2,
      depositHeldIdr: 40_000,
    });
    expect(d.depositLedger).toHaveLength(1);
    // The number is what staff call the order; the id only links to it.
    expect(d.recentOrders).toEqual([
      {
        id: 'o1',
        orderNumber: 'HM-1',
        status: 'COMPLETED',
        totalIdr: 50_000,
        placedAt: '2026-08-02T00:00:00.000Z',
      },
    ]);
  });

  // The distinction the whole J-2 fix exists for: a customer nobody has data ON, at a depot
  // whose services DID answer, is a real zero. An unreachable service is not.
  it('a customer missing from an answered aggregate is 0, not null', async () => {
    const d = await service(profile(), [], new FakeIdentity(), {
      stats: [
        {
          customerId: 'someone-else',
          name: null,
          phone: null,
          orderCount: 1,
          totalSpent: 1,
          firstOrderAt: null,
          lastOrderAt: null,
        },
      ],
      gallons: [{ customerId: 'someone-else', gallonsOnLoan: 1, depositHeldIdr: 1 }],
    }).getDepotDetail('c1', 'depot-a');

    expect(d.profile).toMatchObject({
      orderCount: 0,
      totalSpentIdr: 0,
      gallonsOnLoan: 0,
      depositHeldIdr: 0,
    });
  });

  /*
   * #26: how LONG the gallons have been out, not only how many. It rides the same three-way
   * honesty as `gallonsOnLoan` next to it: an unreadable ledger is null, a customer with no
   * row owes nothing (0), and a row from a depot-service that predates the fields is null —
   * "not known" — because a 0 there would read as "nobody is late".
   */
  describe('how long the gallons have been out', () => {
    const detail = (gallons: Wired['gallons']) =>
      service(profile(), [], new FakeIdentity(), {
        stats: [],
        gallons,
      }).getDepotDetail('c1', 'depot-a');

    it('passes the depot ledger’s overdue count and oldest date through', async () => {
      const d = await detail([
        {
          customerId: 'c1',
          gallonsOnLoan: 3,
          depositHeldIdr: 60_000,
          overdueGallons: 2,
          oldestIssuedAt: '2026-08-01T00:00:00.000Z',
        },
      ]);
      expect(d.profile).toMatchObject({
        gallonsOnLoan: 3,
        overdueGallons: 2,
        oldestGallonAt: '2026-08-01T00:00:00.000Z',
      });
    });

    it('says none are overdue, and gives no date, for a customer the ledger has no row for', async () => {
      const d = await detail([{ customerId: 'someone-else', gallonsOnLoan: 1, depositHeldIdr: 1 }]);
      expect(d.profile).toMatchObject({ overdueGallons: 0, oldestGallonAt: null });
    });

    it('stays null when the ledger could not be read — not a confident "none overdue"', async () => {
      const d = await detail(null);
      expect(d.profile).toMatchObject({ overdueGallons: null, oldestGallonAt: null });
    });

    it('stays null for a depot-service that has not started reporting it yet', async () => {
      const d = await detail([{ customerId: 'c1', gallonsOnLoan: 3, depositHeldIdr: 60_000 }]);
      expect(d.profile).toMatchObject({
        gallonsOnLoan: 3,
        overdueGallons: null,
        oldestGallonAt: null,
      });
    });
  });

  it('unreachable order-service and depot-service stay null, never 0', async () => {
    const d = await service(profile(), [], new FakeIdentity(), {
      stats: [],
      gallons: null,
    }).getDepotDetail('c1', 'depot-a');
    expect(d.profile).toMatchObject({
      orderCount: null,
      totalSpentIdr: null,
      gallonsOnLoan: null,
      depositHeldIdr: null,
    });
  });

  /*
   * S2 — the three fields this card hardcoded to null. Each has a "not known" state that is
   * NOT the same as its false/zero, and that distinction is the whole point of the tests
   * below: an unreachable service must not print as "not a subscriber", "low churn risk",
   * or "0 km away, inside the radius".
   */
  it('marks a linked subscriber, and everyone else as not one', async () => {
    const sub = await service(profile(), [], new FakeIdentity(), {
      subscribers: ['c1', 'c9'],
    }).getDepotDetail('c1', 'depot-a');
    expect(sub.profile.isSubscriber).toBe(true);

    const not = await service(profile(), [], new FakeIdentity(), {
      subscribers: ['c9'],
    }).getDepotDetail('c1', 'depot-a');
    expect(not.profile.isSubscriber).toBe(false);
  });

  it('leaves isSubscriber and churnRisk null when their services went quiet', async () => {
    const d = await service(profile(), [], new FakeIdentity(), {
      subscribers: null,
      churn: null,
    }).getDepotDetail('c1', 'depot-a');
    expect(d.profile.isSubscriber).toBeNull();
    // Null, never LOW: low risk is the answer a manager acts on by doing nothing.
    expect(d.profile.churnRisk).toBeNull();
  });

  // The pre-S2 shape: neither optional port injected at all. It must behave exactly as it
  // did before — three nulls — rather than throw on a service built the old way.
  it('reports all three as null when neither optional port is wired', async () => {
    // Member of this depot (AUTHZ-A7); what this test is about is the two unwired ports.
    const profiles = {
      findByCustomerId: async () => profile(),
    } as unknown as ProfileRepository;
    const addressRepo = { listByCustomer: async () => [addr({})] } as unknown as AddressRepository;
    const orderCrm: OrderCrmPort = {
      depotCustomerStats: async () => [],
      customerOrders: async () => [],
    };
    const svc = new DepotCrmService(
      new FakeDepotCrmRepository(),
      addressRepo,
      profiles,
      orderCrm,
      { gallonsByCustomer: async () => null, customerLedger: async () => [] } as never,
      new FakeIdentity(),
      {} as never,
    );

    const d = await svc.getDepotDetail('c1', 'depot-a');
    expect(d.profile.isSubscriber).toBeNull();
    expect(d.profile.churnRisk).toBeNull();
    expect(d.addresses[0]).toMatchObject({ distanceKm: null, inRadius: null });
  });

  it('carries the churn band forecast-service scored', async () => {
    const d = await service(profile(), [], new FakeIdentity(), {
      churn: 'HIGH',
    }).getDepotDetail('c1', 'depot-a');
    expect(d.profile.churnRisk).toBe('HIGH');
  });

  it('withholds the churn band of a customer who restricts processing, or when nobody can say', async () => {
    const identity = new FakeIdentity();
    identity.restricted.add('c1');
    const card = () => service(profile(), [], identity, { churn: 'HIGH' }).getDepotDetail('c1', 'depot-a');
    expect((await card()).profile.churnRisk).toBeNull();
    identity.restrictedAmong = async () => Promise.reject(new Error('auth down'));
    expect((await card()).profile.churnRisk).toBeNull();
  });

  it('measures each address against the depot radius, to one decimal', async () => {
    // ~1.1 km north of the depot, well inside a 5 km radius.
    const d = await service(
      profile(),
      [addr({ latitude: -6.89, longitude: 107.6 })],
      new FakeIdentity(),
      {
        geo: { lat: -6.9, lng: 107.6, serviceRadiusKm: 5 },
      },
    ).getDepotDetail('c1', 'depot-a');
    expect(d.addresses[0].distanceKm).toBeCloseTo(1.1, 1);
    expect(d.addresses[0].inRadius).toBe(true);
  });

  it('calls an address beyond the radius out of range', async () => {
    const d = await service(
      profile(),
      [addr({ latitude: -7.4, longitude: 107.6 })],
      new FakeIdentity(),
      {
        geo: { lat: -6.9, lng: 107.6, serviceRadiusKm: 5 },
      },
    ).getDepotDetail('c1', 'depot-a');
    expect(d.addresses[0].distanceKm).toBeGreaterThan(5);
    expect(d.addresses[0].inRadius).toBe(false);
  });

  it('judges an address by the depot drawn area, not its radius, when it has one', async () => {
    // A square around (-6.9, 107.6) with a 1 km radius: the address is ~4.4 km away, outside
    // the radius but inside the drawn area, and the shop would serve it.
    const area = [
      [
        { lat: -6.95, lng: 107.55 },
        { lat: -6.95, lng: 107.65 },
        { lat: -6.85, lng: 107.65 },
        { lat: -6.85, lng: 107.55 },
      ],
    ];
    const ask = (latitude: number, longitude: number) =>
      service(profile(), [addr({ latitude, longitude })], new FakeIdentity(), {
        geo: { lat: -6.9, lng: 107.6, serviceRadiusKm: 1, serviceArea: area },
      }).getDepotDetail('c1', 'depot-a');
    expect((await ask(-6.9, 107.64)).addresses[0].inRadius).toBe(true);
    expect((await ask(-6.9, 107.7)).addresses[0].inRadius).toBe(false);
  });

  // An address nobody pinned cannot be in or out of a radius. Answering "0 km, in range"
  // would send a courier to a place the system does not actually know.
  it.each([
    [
      'the address has no coordinates',
      { latitude: null, longitude: null },
      { lat: -6.9, lng: 107.6, serviceRadiusKm: 5 },
    ],
    ['the depot location could not be read', {}, null],
  ])('leaves distance and inRadius null when %s', async (_label, addrOver, geo) => {
    const d = await service(profile(), [addr(addrOver)], new FakeIdentity(), {
      geo: geo as never,
    }).getDepotDetail('c1', 'depot-a');
    expect(d.addresses[0].distanceKm).toBeNull();
    expect(d.addresses[0].inRadius).toBeNull();
  });
});

/*
 * P2-2. A depot fixes where one of its customers' doors is: coordinates or a Maps link, the
 * same reader the imports use. Only its own customer, only that customer's address, and the
 * pin it replaced goes on the record — a pin decides which depot their orders route to.
 */
describe('DepotCrmService.setAddressPin (P2-2)', () => {
  const staff = { sub: 'staff-1', role: 'MANAGER', depotId: 'depot-a', depotIds: ['depot-a'] } as never;
  const stored: AddressRecord = {
    id: 'a1',
    customerId: 'c1',
    label: 'Rumah',
    recipientName: 'Budi',
    phone: '0812',
    addressLine: 'Jl. Air 1',
    city: 'Bandung',
    province: null,
    postalCode: null,
    latitude: -6.95,
    longitude: 107.65,
    notes: null,
    isPrimary: true,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  };
  const SEEN = '2026-01-01T00:00:00.000Z'; // stored.updatedAt, as the card showed it
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  // depot-a: 10 km around -6.93, 107.62 — the stored pin (-6.95, 107.65) is inside it.
  const AREA = { lat: -6.93, lng: 107.62, serviceRadiusKm: 10 };
  function build(
    opts: {
      favorite?: string | null;
      orders?: number;
      address?: AddressRecord | null;
      geo?: typeof AREA | null;
      regions?: RegionLookup;
    } = {},
  ) {
    const update = jest.fn(async (_c: string, _id: string, patch: object) => ({ ...stored, ...patch }));
    const profiles = {
      findByCustomerId: async () =>
        opts.favorite === null ? null : { customerId: 'c1', favoriteDepotId: opts.favorite ?? 'depot-a' },
    } as unknown as ProfileRepository;
    const addresses = {
      findByIdForCustomer: async () => (opts.address === undefined ? stored : opts.address),
      update,
    } as unknown as AddressRepository;
    const orderCrm = {
      depotCustomerStats: async () => [],
      customerOrders: jest.fn(async () => Array.from({ length: opts.orders ?? 0 }, () => ({}))),
    } as unknown as OrderCrmPort;
    const depotProfile = { geo: async () => (opts.geo === undefined ? AREA : opts.geo) };
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as never;
    const svc = new DepotCrmService(
      new FakeDepotCrmRepository(),
      addresses,
      profiles,
      orderCrm,
      {} as never,
      new FakeIdentity(),
      { authServiceUrl: 'http://auth', internalServiceKey: 'k' } as never,
      depotProfile as never,
      undefined,
      opts.regions,
    );
    return { svc, update, fetchMock, orderCrm };
  }

  it('stores the region codes of a staff pin when a lookup is wired (HD-20a)', async () => {
    const sq = [107.5, -7, 107.7, -7, 107.7, -6.8, 107.5, -6.8, 107.5, -7];
    const regions = new RegionLookup({
      adm3: [{ c: '320101', n: 'K', b: [107.5, -7, 107.7, -6.8], g: [[sq]] }],
      adm4: [],
    });
    const { svc, update } = build({ regions });
    await svc.setAddressPin(staff, 'c1', 'a1', 'depot-a', '-6.914744, 107.60981', SEEN);
    expect(update).toHaveBeenCalledWith(
      'c1',
      'a1',
      expect.objectContaining({ kecamatanCode: '320101', kelurahanCode: null, regionSource: 'PIN' }),
    );
  });

  it('sets a pin from a Maps link, as STAFF with no accuracy claimed, and records what it replaced', async () => {
    const { svc, update, fetchMock } = build();
    const out = await svc.setAddressPin(
      staff,
      'c1',
      'a1',
      'depot-a',
      'https://www.google.com/maps/place/X/@-6.0,106.0,15z/data=!3d-6.914744!4d107.60981',
      SEEN,
    );
    expect(update).toHaveBeenCalledWith('c1', 'a1', {
      latitude: -6.914744,
      longitude: 107.60981,
      pinSource: 'STAFF',
      pinAccuracyM: null,
      kecamatanCode: null,
      kelurahanCode: null,
      regionSource: null,
    });
    expect(out).toMatchObject({ pinSource: 'STAFF', latitude: -6.914744 });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://auth/api/v1/auth/audit/internal');
    expect(JSON.parse((init as { body: string }).body)).toMatchObject({
      action: 'customer.address.location.set',
      actorId: 'staff-1',
      target: 'c1',
      metadata: { depotId: 'depot-a', addressId: 'a1', before: [-6.95, 107.65], after: [-6.914744, 107.60981] },
    });
  });

  it('serves a customer who ordered there with no favourite, and an address with no pin yet', async () => {
    const { svc, fetchMock } = build({ favorite: null, orders: 2, address: { ...stored, latitude: null, longitude: null } });
    await expect(
      svc.setAddressPin(staff, 'c1', 'a1', 'depot-a', '-6.91, 107.61', SEEN),
    ).resolves.toBeTruthy();
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body).metadata.before).toBeNull();
  });

  it('refuses another depot, a stranger, a foreign address and an unreadable link — and writes nothing', async () => {
    const other = build();
    await expect(
      other.svc.setAddressPin(staff, 'c1', 'a1', 'depot-b', '-6.91, 107.61'),
    ).rejects.toThrow(/hanya boleh mengakses depot/);
    const stranger = build({ favorite: 'depot-z', orders: 0 });
    await expect(stranger.svc.setAddressPin(staff, 'c1', 'a1', 'depot-a', '-6.91, 107.61')).rejects.toThrow(
      'Pelanggan ini tidak terdaftar di depot ini.',
    );
    const missing = build({ address: null });
    await expect(missing.svc.setAddressPin(staff, 'c1', 'a9', 'depot-a', '-6.91, 107.61')).rejects.toThrow(
      'Alamat ini tidak ditemukan.',
    );
    const short = build();
    await expect(
      short.svc.setAddressPin(staff, 'c1', 'a1', 'depot-a', 'https://maps.app.goo.gl/abc'),
    ).rejects.toThrow(/Link pendek/);
    for (const b of [stranger, missing, short]) expect(b.update).not.toHaveBeenCalled();
  });

  it('asks order history only when the favourite does not already prove membership', async () => {
    const fav = build();
    await fav.svc.setAddressPin(staff, 'c1', 'a1', 'depot-a', '-6.91, 107.61', SEEN);
    expect(fav.orderCrm.customerOrders).not.toHaveBeenCalled();
  });

  /*
   * A pin decides which depot the customer's orders route to. Moving a pin that sits in
   * another depot's area would hand that customer to this one, so it is the other depot's
   * (or head office's) to fix — and an area that cannot be read cannot be checked.
   */
  it("refuses a pin in another depot's area, or when this depot's area is unknown", async () => {
    const far = build({ address: { ...stored, latitude: -6.2, longitude: 106.8 } });
    await expect(far.svc.setAddressPin(staff, 'c1', 'a1', 'depot-a', '-6.91, 107.61', SEEN)).rejects.toThrow(
      /di luar area depot ini/,
    );
    const blind = build({ geo: null });
    await expect(blind.svc.setAddressPin(staff, 'c1', 'a1', 'depot-a', '-6.91, 107.61', SEEN)).rejects.toThrow(
      /di luar area depot ini/,
    );
    for (const b of [far, blind]) expect(b.update).not.toHaveBeenCalled();
  });

  // CA-2-53: a pin somebody moved after this card was shown is not overwritten blind.
  it('refuses a fix built on a stale card, or one that names no version', async () => {
    const stale = build();
    await expect(
      stale.svc.setAddressPin(staff, 'c1', 'a1', 'depot-a', '-6.91, 107.61', '2025-12-31T00:00:00.000Z'),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      stale.svc.setAddressPin(staff, 'c1', 'a1', 'depot-a', '-6.91, 107.61'),
    ).rejects.toMatchObject({ status: 409 });
    expect(stale.update).not.toHaveBeenCalled();
  });

  it('leaves the same pin alone, with whatever is known about it', async () => {
    const same = build({ address: { ...stored, pinSource: 'GPS', pinAccuracyM: 8 } });
    await expect(
      same.svc.setAddressPin(staff, 'c1', 'a1', 'depot-a', '-6.95, 107.65', SEEN),
    ).resolves.toMatchObject({ pinSource: 'GPS', pinAccuracyM: 8 });
    expect(same.update).not.toHaveBeenCalled();
    expect(same.fetchMock).not.toHaveBeenCalled();
  });
});
