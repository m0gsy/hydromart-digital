import { Role } from '../../src/domain/customer/role.enum';
import { CustomerStatus } from '../../src/domain/customer/customer-status.enum';
import { OtpPurpose } from '../../src/domain/otp/otp-purpose.enum';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { CustomerPrismaRepository } from '../../src/infrastructure/prisma/repositories/customer.prisma.repository';
import { OtpTokenPrismaRepository } from '../../src/infrastructure/prisma/repositories/otp-token.prisma.repository';
import { RefreshTokenPrismaRepository } from '../../src/infrastructure/prisma/repositories/refresh-token.prisma.repository';
import { AuditLogPrismaRepository } from '../../src/infrastructure/prisma/repositories/audit-log.prisma.repository';
import { CapabilityOverridePrismaRepository } from '../../src/infrastructure/prisma/repositories/capability-override.prisma.repository';
import { Customer } from '../../src/domain/customer/customer.entity';

const customerRow = () => ({
  id: 'cust-1',
  phone: '+6281234567890',
  email: 'budi@x.com',
  fullName: 'Budi',
  role: 'CUSTOMER',
  status: 'ACTIVE',
  googleSub: null,
  avatarUrl: null,
  assignedDepotId: null,
  vehicleType: null,
  plateNumber: null,
  phoneVerifiedAt: new Date('2026-01-01'),
  lastLoginAt: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
});

describe('CustomerPrismaRepository', () => {
  const model = {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  };
  const prisma = { customer: model } as unknown as PrismaService;
  const repo = new CustomerPrismaRepository(prisma);

  beforeEach(() => jest.clearAllMocks());

  it('maps a persisted row to a domain entity', async () => {
    model.findUnique.mockResolvedValue(customerRow());
    const customer = await repo.findById('cust-1');
    expect(customer?.role).toBe(Role.CUSTOMER);
    expect(customer?.status).toBe(CustomerStatus.ACTIVE);
    expect(model.findUnique).toHaveBeenCalledWith({ where: { id: 'cust-1' } });
  });

  it('returns null when not found', async () => {
    model.findUnique.mockResolvedValue(null);
    expect(await repo.findByPhone('+62800')).toBeNull();
    expect(await repo.findByEmail('x@x.com')).toBeNull();
    expect(await repo.findByGoogleSub('sub')).toBeNull();
  });

  it('creates a customer with the mapped role', async () => {
    model.create.mockResolvedValue(customerRow());
    await repo.create({
      phone: '+6281234567890',
      email: null,
      fullName: null,
      role: Role.CUSTOMER,
    });
    expect(model.create).toHaveBeenCalledWith({
      data: {
        phone: '+6281234567890',
        email: null,
        fullName: null,
        role: 'CUSTOMER',
        assignedDepotId: null,
        vehicleType: null,
        plateNumber: null,
        firstSource: null,
        lastSource: null,
      },
    });
  });

  it('writes the campaign codes a self-registration carries (HD-8)', async () => {
    model.create.mockResolvedValue(customerRow());
    await repo.create({
      phone: '+6281234567890',
      email: null,
      fullName: null,
      role: Role.CUSTOMER,
      firstSource: 'pameran',
      lastSource: 'meta-iklan',
    });
    expect(model.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ firstSource: 'pameran', lastSource: 'meta-iklan' }),
    });
  });

  it('persists entity mutations via update', async () => {
    model.update.mockResolvedValue(customerRow());
    const customer = Customer.fromPersistence({
      ...customerRow(),
      role: Role.CUSTOMER,
      status: CustomerStatus.ACTIVE,
    });
    await repo.save(customer);
    expect(model.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'cust-1' },
        data: expect.objectContaining({ status: 'ACTIVE' }),
      }),
    );
    // F-002: a profile edit that read the row before the number moved must not put the old one back.
    expect(model.update.mock.calls[0]![0].data).not.toHaveProperty('phone');
  });
});

// F-002: the number and nothing else, and only while the account still has the one that was read.
describe('CustomerPrismaRepository.movePhone', () => {
  const given = (count: number | Error) => {
    const customer = {
      updateMany: jest.fn(async () => {
        if (count instanceof Error) throw count;
        return { count };
      }),
      findUnique: jest.fn().mockResolvedValue({ ...customerRow(), phone: '+6281300000001' }),
    };
    return { customer, repo: new CustomerPrismaRepository({ customer } as unknown as PrismaService) };
  };

  it('writes one column, on the account as it was read', async () => {
    const { customer, repo } = given(1);
    await expect(repo.movePhone('cust-1', '+6281234567890', '+6281300000001')).resolves.toMatchObject({ phone: '+6281300000001' });
    expect(customer.updateMany).toHaveBeenCalledWith({
      where: { id: 'cust-1', phone: '+6281234567890', status: { not: 'DELETED' } },
      data: { phone: '+6281300000001' },
    });
  });

  it('answers null when that is no longer its number, and passes a failure on', async () => {
    await expect(given(0).repo.movePhone('cust-1', 'a', 'b')).resolves.toBeNull();
    await expect(given(new Error('down')).repo.movePhone('cust-1', 'a', 'b')).rejects.toThrow('down');
  });
});

describe('OtpTokenPrismaRepository', () => {
  const model = {
    create: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
    count: jest.fn(),
  };
  const prisma = { otpToken: model } as unknown as PrismaService;
  const repo = new OtpTokenPrismaRepository(prisma);
  const otpRow = {
    id: 'otp-1',
    customerId: 'cust-1',
    purpose: 'LOGIN',
    codeHash: 'hashed',
    expiresAt: new Date(),
    attempts: 0,
    consumedAt: null,
    createdAt: new Date(),
  };

  beforeEach(() => jest.clearAllMocks());

  describe('issueExclusive', () => {
    const refreshModel = { findFirst: jest.fn() };
    const tx = { $executeRaw: jest.fn(), otpToken: model, refreshToken: refreshModel };
    const $transaction = jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx));
    const locked = new OtpTokenPrismaRepository({ $transaction } as unknown as PrismaService);
    const now = new Date('2026-10-30T10:00:00Z');
    const data = {
      customerId: 'cust-1',
      purpose: OtpPurpose.LOGIN,
      codeHash: 'h',
      expiresAt: new Date('2026-10-30T10:05:00Z'),
    };

    // AUTH-1: nobody in these has used up the day, and no address is known.
    beforeEach(() => {
      model.count.mockResolvedValue(0);
      refreshModel.findFirst.mockResolvedValue(null);
    });

    it('takes the lock, and answers the remaining cooldown without writing', async () => {
      model.findFirst.mockResolvedValue({ ...otpRow, createdAt: new Date(now.getTime() - 20_000) });
      const out = await locked.issueExclusive(data, 60, now, 10, 10);
      expect(out).toEqual({ cooldownRemaining: 40 });
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(model.create).not.toHaveBeenCalled();
    });

    it('invalidates the old challenge once the cooldown has passed, then stores the new one', async () => {
      model.findFirst.mockResolvedValue({ ...otpRow, createdAt: new Date(now.getTime() - 90_000) });
      model.create.mockResolvedValue(otpRow);
      const out = await locked.issueExclusive(data, 60, now, 10, 10);
      expect('token' in out).toBe(true);
      expect(model.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { consumedAt: now } }),
      );
    });

    it('just stores the first challenge when none is outstanding', async () => {
      model.findFirst.mockResolvedValue(null);
      model.create.mockResolvedValue(otpRow);
      await locked.issueExclusive({ ...data, targetPhone: '+62812' }, 60, now, 10, 10);
      expect(model.updateMany).not.toHaveBeenCalled();
      expect(model.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ targetPhone: '+62812' }),
      });
    });

    /*
     * AUTH-1. The daily cap counts the customer's challenges of EVERY purpose over the 24 hours
     * before `now`, inside the same locked step as the insert, and the lock is the customer's —
     * a lock per purpose would let two purposes at once both read N-1 and both get in.
     */
    it('counts the customer across purposes over the last 24 hours, under one lock per customer', async () => {
      model.findFirst.mockResolvedValue(null);
      model.create.mockResolvedValue(otpRow);
      await locked.issueExclusive(data, 60, now, 10, 10);
      expect(model.count).toHaveBeenCalledWith({
        where: { customerId: 'cust-1', createdAt: { gt: new Date('2026-10-29T10:00:00Z') } },
      });
      expect(tx.$executeRaw).toHaveBeenCalledWith(expect.anything(), 'otp:cust-1');
    });

    it('lets the N-th challenge in and refuses the N+1-th', async () => {
      model.findFirst.mockResolvedValue(null);
      model.create.mockResolvedValue(otpRow);
      model.count.mockResolvedValue(9);
      expect('token' in (await locked.issueExclusive(data, 60, now, 10, 10))).toBe(true);

      model.count.mockResolvedValue(10);
      await expect(locked.issueExclusive(data, 60, now, 10, 10)).resolves.toEqual({
        dailyLimitReached: true,
      });
    });

    it('writes nothing when it refuses, so the code already on the phone stays valid', async () => {
      // An old challenge whose cooldown is over: a request that got in would consume it.
      model.findFirst.mockResolvedValue({ ...otpRow, createdAt: new Date(now.getTime() - 90_000) });
      model.count.mockResolvedValue(10);
      await locked.issueExclusive(data, 60, now, 10, 10);
      expect(model.updateMany).not.toHaveBeenCalled();
      expect(model.create).not.toHaveBeenCalled();
    });
    /*
     * AUTH-1 (20 Dec): a second count, of the codes this address asked for, against the smaller
     * cap. One address spends at most its share; the owner, asking from their own, still gets in.
     */
    it('counts the codes this address asked for, and refuses past its share', async () => {
      model.findFirst.mockResolvedValue(null);
      model.create.mockResolvedValue(otpRow);
      model.count.mockResolvedValueOnce(12).mockResolvedValueOnce(9);
      const withIp = { ...data, requestIp: '203.0.113.7' };
      expect('token' in (await locked.issueExclusive(withIp, 60, now, 30, 10))).toBe(true);
      expect(model.count).toHaveBeenLastCalledWith({
        where: {
          customerId: 'cust-1',
          requestIp: '203.0.113.7',
          createdAt: { gt: new Date('2026-10-29T10:00:00Z') },
        },
      });
      expect(model.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ requestIp: '203.0.113.7' }),
      });

      model.count.mockResolvedValueOnce(12).mockResolvedValueOnce(10);
      model.create.mockClear();
      await expect(locked.issueExclusive(withIp, 60, now, 30, 10)).resolves.toEqual({
        dailyLimitReached: true,
      });
      expect(model.create).not.toHaveBeenCalled();
    });

    it('counts a request with no address against the per-number cap only', async () => {
      model.findFirst.mockResolvedValue(null);
      model.create.mockResolvedValue(otpRow);
      model.count.mockResolvedValue(12);
      expect('token' in (await locked.issueExclusive(data, 60, now, 30, 10))).toBe(true);
      expect(model.count).toHaveBeenCalledTimes(1);
      expect(model.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ requestIp: null }),
      });
    });

    /*
     * AUTH-1 (21 Dec): the per-number cap has one exception, an address this customer has signed
     * in from (a refresh_tokens row) in the 30 days before `now`. Strangers on many addresses can
     * spend the number's day, but not the owner's way back in. The refresh-token mock answers the
     * way the query reads, so the customer, the address and the cutoff in its `where` all count.
     */
    describe('once the per-number cap is reached', () => {
      const OWNER_IP = '198.51.100.4';
      const owner = { ...data, requestIp: OWNER_IP };
      const DAY = 24 * 60 * 60 * 1000;
      type SignIn = { id: string; customerId: string; ipAddress: string; createdAt: Date };
      type SignInWhere = { customerId: string; ipAddress: string; createdAt: { gt: Date } };
      const signIn = (
        over: { customerId?: string; ipAddress?: string; ageDays?: number } = {},
      ): SignIn => ({
        id: 'rt-1',
        customerId: over.customerId ?? 'cust-1',
        ipAddress: over.ipAddress ?? OWNER_IP,
        createdAt: new Date(now.getTime() - (over.ageDays ?? 1) * DAY),
      });
      /** `rows` are the sign-ins on file; the number is at 30 of 30, this address at `perAddress`. */
      const given = (rows: SignIn[], perAddress = 2) => {
        model.findFirst.mockResolvedValue(null);
        model.create.mockResolvedValue(otpRow);
        model.count.mockImplementation(async ({ where }: { where: { requestIp?: string } }) =>
          where.requestIp ? perAddress : 30,
        );
        refreshModel.findFirst.mockImplementation(
          async ({ where }: { where: SignInWhere }) =>
            rows.find(
              (r) =>
                r.customerId === where.customerId &&
                r.ipAddress === where.ipAddress &&
                r.createdAt > where.createdAt.gt,
            ) ?? null,
        );
      };

      it('still issues to an address the account signed in from in the last 30 days', async () => {
        given([signIn({ ageDays: 29 })]);
        expect('token' in (await locked.issueExclusive(owner, 60, now, 30, 10))).toBe(true);
        expect(refreshModel.findFirst).toHaveBeenCalledWith({
          where: {
            customerId: 'cust-1',
            ipAddress: OWNER_IP,
            createdAt: { gt: new Date('2026-09-30T10:00:00Z') },
          },
          select: { id: true },
        });
        expect(model.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ requestIp: OWNER_IP }),
        });
      });

      it('refuses when the only sign-in from that address is older than 30 days', async () => {
        given([signIn({ ageDays: 31 })]);
        await expect(locked.issueExclusive(owner, 60, now, 30, 10)).resolves.toEqual({
          dailyLimitReached: true,
        });
        expect(model.create).not.toHaveBeenCalled();
        expect(model.updateMany).not.toHaveBeenCalled();
      });

      it('refuses an address this account never signed in from', async () => {
        given([
          // Another address of this account, and this address on somebody else's account.
          signIn({ ipAddress: '203.0.113.7' }),
          signIn({ customerId: 'cust-2' }),
        ]);
        await expect(locked.issueExclusive(owner, 60, now, 30, 10)).resolves.toEqual({
          dailyLimitReached: true,
        });
        expect(model.create).not.toHaveBeenCalled();
      });

      it('refuses a request with no address without looking for one', async () => {
        given([signIn()]);
        await expect(locked.issueExclusive(data, 60, now, 30, 10)).resolves.toEqual({
          dailyLimitReached: true,
        });
        expect(refreshModel.findFirst).not.toHaveBeenCalled();
        expect(model.create).not.toHaveBeenCalled();
      });

      it('still holds a known address to its own share', async () => {
        given([signIn()], 10);
        await expect(locked.issueExclusive(owner, 60, now, 30, 10)).resolves.toEqual({
          dailyLimitReached: true,
        });
        expect(model.create).not.toHaveBeenCalled();
      });

      // F-002: a stolen session makes any address known, by refreshing its token there.
      it.each([OtpPurpose.PHONE_CHANGE, OtpPurpose.PHONE_CHANGE_OLD])('has no exception for %s', async (purpose) => {
        given([signIn()]);
        await expect(locked.issueExclusive({ ...owner, purpose }, 60, now, 30, 10)).resolves.toEqual({ dailyLimitReached: true });
        expect(refreshModel.findFirst).not.toHaveBeenCalled();
      });

      it('does not read the refresh tokens while the per-number cap has room', async () => {
        given([signIn()]);
        model.count.mockImplementation(async ({ where }: { where: { requestIp?: string } }) =>
          where.requestIp ? 2 : 29,
        );
        expect('token' in (await locked.issueExclusive(owner, 60, now, 30, 10))).toBe(true);
        expect(refreshModel.findFirst).not.toHaveBeenCalled();
      });
    });
  });

  it('counts the codes sent to a number somebody wants to move to, over all accounts (F-002)', async () => {
    const tx = { $executeRaw: jest.fn(), otpToken: model };
    const locked = new OtpTokenPrismaRepository({
      $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    } as unknown as PrismaService);
    const now = new Date('2026-10-30T10:00:00Z');
    const since = new Date('2026-10-29T10:00:00Z');
    const data = { customerId: 'cust-1', purpose: OtpPurpose.PHONE_CHANGE, codeHash: 'h', targetPhone: '+62812', expiresAt: now };
    model.count.mockResolvedValueOnce(5);
    await expect(locked.issueExclusive(data, 60, now, 30, 10)).resolves.toEqual({ dailyLimitReached: true });
    expect(model.count).toHaveBeenCalledWith({
      where: { targetPhone: '+62812', purpose: 'PHONE_CHANGE', expiresAt: { gt: since }, createdAt: { gt: since } },
    });
    expect(model.create).not.toHaveBeenCalled();

    model.count.mockResolvedValueOnce(4).mockResolvedValueOnce(0);
    model.findFirst.mockResolvedValue(null);
    model.create.mockResolvedValue(otpRow);
    expect('token' in (await locked.issueExclusive(data, 60, now, 30, 10))).toBe(true);
    // Counted under a lock of the number itself: the other one is per account.
    expect(tx.$executeRaw.mock.calls.map(([, name]) => name)).toEqual([
      'otp:cust-1', 'otp-target:+62812', 'otp:cust-1', 'otp-target:+62812',
    ]);
  });

  it('adds up the guesses at one purpose since a moment (F-002)', async () => {
    const aggregate = jest.fn().mockResolvedValueOnce({ _sum: { attempts: 7 } }).mockResolvedValueOnce({ _sum: { attempts: null } });
    const counting = new OtpTokenPrismaRepository({ otpToken: { aggregate } } as unknown as PrismaService);
    const since = new Date('2026-10-29T10:00:00Z');
    await expect(counting.attemptsSince('cust-1', OtpPurpose.PHONE_CHANGE, since)).resolves.toBe(7);
    await expect(counting.attemptsSince('cust-1', OtpPurpose.PHONE_CHANGE, since)).resolves.toBe(0);
    expect(aggregate).toHaveBeenCalledWith({
      where: { customerId: 'cust-1', purpose: 'PHONE_CHANGE', createdAt: { gt: since } },
      _sum: { attempts: true },
    });
  });

  it('creates a token with the mapped purpose', async () => {
    model.create.mockResolvedValue(otpRow);
    const record = await repo.create({
      customerId: 'cust-1',
      purpose: OtpPurpose.LOGIN,
      codeHash: 'hashed',
      expiresAt: otpRow.expiresAt,
    });
    expect(record.purpose).toBe(OtpPurpose.LOGIN);
    expect(model.create).toHaveBeenCalled();
  });

  it('finds the active token for a purpose', async () => {
    model.findFirst.mockResolvedValue(otpRow);
    const record = await repo.findActive('cust-1', OtpPurpose.LOGIN);
    expect(record?.id).toBe('otp-1');
    expect(model.findFirst).toHaveBeenCalledWith({
      where: { customerId: 'cust-1', purpose: 'LOGIN', consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('claims an attempt only while one is left', async () => {
    model.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(repo.claimAttempt('otp-1', 5)).resolves.toBe(true);
    expect(model.updateMany).toHaveBeenCalledWith({
      where: { id: 'otp-1', consumedAt: null, attempts: { lt: 5 } },
      data: { attempts: { increment: 1 } },
    });
    model.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(repo.claimAttempt('otp-1', 5)).resolves.toBe(false);
  });

  it('AUT-08: deletes challenges that expired before the cutoff', async () => {
    const cutoff = new Date('2026-10-01');
    model.deleteMany.mockResolvedValue({ count: 4 });
    await expect(repo.deleteExpiredBefore(cutoff)).resolves.toBe(4);
    expect(model.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: cutoff } },
    });
  });

  it('consumes and bulk-consumes', async () => {
    model.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(repo.markConsumed('otp-1', new Date())).resolves.toBe(true);
    expect(model.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'otp-1', consumedAt: null },
      data: { consumedAt: expect.any(Date) },
    });
    // Already consumed by a parallel request: this call burned nothing.
    model.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(repo.markConsumed('otp-1', new Date())).resolves.toBe(false);
    await repo.consumeAllForPurpose('cust-1', OtpPurpose.LOGIN, new Date());
    expect(model.updateMany).toHaveBeenCalledTimes(3);
  });
});

describe('RefreshTokenPrismaRepository', () => {
  const model = {
    deleteMany: jest.fn(),
    create: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    findMany: jest.fn(),
  };
  // The family/customer sweeps run in a transaction behind a row lock on the customer.
  const queryRaw = jest.fn().mockResolvedValue([]);
  const prisma = {
    refreshToken: model,
    $transaction: (fn: (tx: unknown) => unknown) => fn({ refreshToken: model, $queryRaw: queryRaw }),
  } as unknown as PrismaService;
  const repo = new RefreshTokenPrismaRepository(prisma);

  beforeEach(() => jest.clearAllMocks());

  it('delegates create/find/revoke operations to prisma', async () => {
    model.create.mockResolvedValue({ id: 'rt-1' });
    model.findUnique.mockResolvedValue({ id: 'rt-1' });
    model.findMany.mockResolvedValue([{ id: 'rt-1' }]);

    await repo.create({
      customerId: 'cust-1',
      tokenHash: 'hmac',
      familyId: 'fam-1',
      expiresAt: new Date(),
      userAgent: null,
      ipAddress: null,
      // CA-2-06: the app stamps the mint time now — the idle check reads it, and a security
      // interval measured across app-vs-database clock skew is not one you can reason about.
      createdAt: new Date(),
    });
    await repo.findByTokenHash('hmac');
    await repo.revoke('rt-1', new Date(), 'rt-2');
    await repo.revokeFamily('fam-1', new Date());
    await repo.revokeAllForCustomer('cust-1', new Date());
    const active = await repo.listActiveForCustomer('cust-1', new Date());

    expect(active).toHaveLength(1);
    // revoke (conditional), revokeFamily and revokeAllForCustomer are all updateMany now;
    // the last two each take the customer row lock first.
    expect(model.updateMany).toHaveBeenCalledTimes(3);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it('AUT-08: deletes sessions that expired before the cutoff', async () => {
    const cutoff = new Date('2026-10-01');
    model.deleteMany.mockResolvedValue({ count: 2 });
    await expect(repo.deleteExpiredBefore(cutoff)).resolves.toBe(2);
    expect(model.deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: cutoff } } });
  });

  describe('rotate', () => {
    const data = {
      customerId: 'cust-1',
      tokenHash: 'hmac',
      familyId: 'fam-1',
      expiresAt: new Date(),
      userAgent: null,
      ipAddress: null,
      createdAt: new Date(),
    };

    it('creates the child and claims the parent under the customer lock', async () => {
      model.create.mockResolvedValue({ id: 'rt-2' });
      model.updateMany.mockResolvedValue({ count: 1 });

      const child = await repo.rotate('rt-1', new Date(), data);

      expect(child).toEqual({ id: 'rt-2' });
      expect(queryRaw).toHaveBeenCalledTimes(1);
      expect(model.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: 'rt-1', revokedAt: null },
        data: { replacedById: 'rt-2' },
      });
    });

    it('returns null (and so rolls the child back) when the parent was already revoked', async () => {
      model.create.mockResolvedValue({ id: 'rt-2' });
      model.updateMany.mockResolvedValue({ count: 0 });

      expect(await repo.rotate('rt-1', new Date(), data)).toBeNull();
    });

    it('lets an unexpected failure through instead of reporting a lost race', async () => {
      model.create.mockRejectedValue(new Error('db down'));

      await expect(repo.rotate('rt-1', new Date(), data)).rejects.toThrow('db down');
    });
  });
});

describe('AuditLogPrismaRepository', () => {
  it('records an audit entry', async () => {
    const create = jest.fn().mockResolvedValue({});
    const prisma = { auditLog: { create } } as unknown as PrismaService;
    const repo = new AuditLogPrismaRepository(prisma);

    await repo.record({
      customerId: 'cust-1',
      action: 'auth.login.succeeded',
      success: true,
      ipAddress: '127.0.0.1',
      userAgent: 'jest',
      metadata: { foo: 'bar' },
    });

    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'auth.login.succeeded', success: true }),
    });
  });
});

// The lookups and repositories nothing had constructed yet: every by-key miss, the empty-id
// short-circuit, the created-customer count windows, retention pruning, and the whole
// capability-override table (the source of the runtime RBAC patch).
describe('remaining prisma repository paths', () => {
  it('returns null from every by-key customer lookup that misses', async () => {
    const customer = { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn() };
    const repo = new CustomerPrismaRepository({ customer } as unknown as PrismaService);
    expect(await repo.findById('nope')).toBeNull();
    expect(await repo.findByPhone('+628000000000')).toBeNull();
    expect(await repo.findByEmail('nobody@x.com')).toBeNull();
    expect(await repo.findByGoogleSub('sub-x')).toBeNull();
    // An empty id list never touches the database.
    expect(await repo.findByIds([])).toEqual([]);
    expect(customer.findMany).not.toHaveBeenCalled();
  });

  it('maps a batch of ids to entities', async () => {
    const customer = { findMany: jest.fn().mockResolvedValue([customerRow()]) };
    const repo = new CustomerPrismaRepository({ customer } as unknown as PrismaService);
    const out = await repo.findByIds(['cust-1']);
    expect(out[0]?.id).toBe('cust-1');
    expect(customer.findMany).toHaveBeenCalledWith({ where: { id: { in: ['cust-1'] } } });
  });

  // Deleting an account is one transaction with a guard inside it: the platform must never
  // end up with no super admin, and two concurrent deletes of two DIFFERENT super admins
  // must not each see the other as the survivor.
  describe('markDeletedGuardingLastSuperAdmin', () => {
    const repoWith = (target: unknown, live: { id: string }[] = []) => {
      const update = jest.fn().mockResolvedValue({});
      const tx = {
        customer: { findUnique: jest.fn().mockResolvedValue(target), update },
        $queryRaw: jest.fn().mockResolvedValue(live),
      };
      const prisma = {
        $transaction: (fn: (t: unknown) => unknown) => fn(tx),
      } as unknown as PrismaService;
      return { repo: new CustomerPrismaRepository(prisma), tx, update };
    };

    it('reports not-found rather than pretending it deleted something', async () => {
      const { repo, update } = repoWith(null);
      await expect(repo.markDeletedGuardingLastSuperAdmin('gone')).resolves.toBe('not-found');
      expect(update).not.toHaveBeenCalled();
    });

    it('deletes an ordinary customer without touching the super-admin lock', async () => {
      const { repo, tx, update } = repoWith({ role: 'CUSTOMER' });
      await expect(repo.markDeletedGuardingLastSuperAdmin('cust-1')).resolves.toBe('deleted');
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith({
        where: { id: 'cust-1' },
        data: { status: 'DELETED' },
      });
    });

    // The lock covers EVERY active super admin including the target: with `id <> target`
    // in it, two concurrent deletes each lock only the other and both go through.
    it('refuses to delete the last super admin', async () => {
      const { repo, update } = repoWith({ role: 'SUPER_ADMIN' }, [{ id: 'sa-1' }]);
      await expect(repo.markDeletedGuardingLastSuperAdmin('sa-1')).resolves.toBe(
        'last-super-admin',
      );
      expect(update).not.toHaveBeenCalled();
    });

    it('deletes a super admin while another one is still active', async () => {
      const { repo, update } = repoWith({ role: 'SUPER_ADMIN' }, [{ id: 'sa-1' }, { id: 'sa-2' }]);
      await expect(repo.markDeletedGuardingLastSuperAdmin('sa-1')).resolves.toBe('deleted');
      expect(update).toHaveBeenCalled();
    });
  });

  // The switch-off twin of the delete guard above: same lock, so two concurrent suspensions
  // of two different super admins cannot each see the other as the survivor.
  describe('suspendGuardingLastSuperAdmin', () => {
    const repoWith = (target: unknown, live: { id: string }[] = []) => {
      const update = jest.fn().mockResolvedValue({});
      const tx = {
        customer: { findUnique: jest.fn().mockResolvedValue(target), update },
        $queryRaw: jest.fn().mockResolvedValue(live),
      };
      const prisma = {
        $transaction: (fn: (t: unknown) => unknown) => fn(tx),
      } as unknown as PrismaService;
      return { repo: new CustomerPrismaRepository(prisma), tx, update };
    };

    it('reports not-found', async () => {
      const { repo, update } = repoWith(null);
      await expect(repo.suspendGuardingLastSuperAdmin('gone')).resolves.toBe('not-found');
      expect(update).not.toHaveBeenCalled();
    });

    it('suspends an ordinary staff login without taking the super-admin lock', async () => {
      const { repo, tx, update } = repoWith({ role: 'KEPALA_DEPOT', status: 'ACTIVE' });
      await expect(repo.suspendGuardingLastSuperAdmin('s-1')).resolves.toBe('suspended');
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith({ where: { id: 's-1' }, data: { status: 'SUSPENDED' } });
    });

    it('refuses the last active super admin and writes nothing', async () => {
      const { repo, update } = repoWith({ role: 'SUPER_ADMIN', status: 'ACTIVE' }, [{ id: 'sa-1' }]);
      await expect(repo.suspendGuardingLastSuperAdmin('sa-1')).resolves.toBe('last-super-admin');
      expect(update).not.toHaveBeenCalled();
    });

    it('suspends a super admin while another is active', async () => {
      const { repo, update } = repoWith({ role: 'SUPER_ADMIN', status: 'ACTIVE' }, [
        { id: 'sa-1' },
        { id: 'sa-2' },
      ]);
      await expect(repo.suspendGuardingLastSuperAdmin('sa-1')).resolves.toBe('suspended');
      expect(update).toHaveBeenCalled();
    });

    it('never re-labels a DELETED identity as suspended', async () => {
      const { repo, update } = repoWith({ role: 'KEPALA_DEPOT', status: 'DELETED' });
      await expect(repo.suspendGuardingLastSuperAdmin('s-2')).resolves.toBe('suspended');
      expect(update).not.toHaveBeenCalled();
    });
  });

  it('counts created customers over an open, one-sided and closed window', async () => {
    const count = jest.fn().mockResolvedValue(7);
    const repo = new CustomerPrismaRepository({ customer: { count } } as unknown as PrismaService);
    const from = new Date('2026-01-01');
    const to = new Date('2026-02-01');
    expect(await repo.countCustomersCreated()).toBe(7);
    expect(count.mock.calls[0][0].where.createdAt).toBeUndefined();
    await repo.countCustomersCreated(from);
    expect(count.mock.calls[1][0].where.createdAt).toEqual({ gte: from });
    await repo.countCustomersCreated(undefined, to);
    expect(count.mock.calls[2][0].where.createdAt).toEqual({ lt: to });
    await repo.countCustomersCreated(from, to);
    expect(count.mock.calls[3][0].where.createdAt).toEqual({ gte: from, lt: to });
  });

  it('prunes audit rows older than the cutoff and writes an entry with no metadata', async () => {
    const auditLog = {
      deleteMany: jest.fn().mockResolvedValue({ count: 12 }),
      create: jest.fn().mockResolvedValue({}),
    };
    const repo = new AuditLogPrismaRepository({ auditLog } as unknown as PrismaService);
    const cutoff = new Date('2026-01-01');
    expect(await repo.deleteOlderThan(cutoff)).toBe(12);
    // A money or access row is never swept unless a (ten-year) cutoff for it is given.
    expect(auditLog.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ longKeep: false, createdAt: { lt: cutoff } }] },
    });
    const longKeepCutoff = new Date('2016-01-01');
    await repo.deleteOlderThan(cutoff, longKeepCutoff);
    expect(auditLog.deleteMany).toHaveBeenLastCalledWith({
      where: {
        OR: [
          { longKeep: false, createdAt: { lt: cutoff } },
          { longKeep: true, createdAt: { lt: longKeepCutoff } },
        ],
      },
    });
    await repo.record({
      customerId: 'u-1',
      action: 'refunds.approve.requested',
      success: true,
      ipAddress: '203.0.113.9',
      userAgent: 'UA',
      kind: 'INTENT',
      longKeep: true,
    });
    expect(auditLog.create.mock.calls[0][0].data).toMatchObject({ kind: 'INTENT', longKeep: true });
    auditLog.create.mockClear();
    await repo.record({
      customerId: null,
      action: 'auth.login.failed',
      success: false,
      ipAddress: null,
      userAgent: null,
    } as never);
    expect(auditLog.create.mock.calls[0][0].data.metadata).toBeUndefined();
    // Nothing labelled it: the column defaults (CHANGE, two years) apply.
    expect(auditLog.create.mock.calls[0][0].data).not.toHaveProperty('kind');
    expect(auditLog.create.mock.calls[0][0].data).not.toHaveProperty('longKeep');
  });

  it('filters the list by kind', async () => {
    const auditLog = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    };
    const customer = { findMany: jest.fn().mockResolvedValue([]) };
    const repo = new AuditLogPrismaRepository({ auditLog, customer } as unknown as PrismaService);
    await repo.list({ page: 1, limit: 20, kinds: ['CHANGE', 'REFUSED'] });
    expect(auditLog.findMany.mock.calls[0][0].where).toMatchObject({ kind: { in: ['CHANGE', 'REFUSED'] } });
    await repo.list({ page: 1, limit: 20 });
    expect(auditLog.findMany.mock.calls[1][0].where).not.toHaveProperty('kind');
  });

  it('counts at most ten thousand rows, so a page turn never scans the whole trail', async () => {
    const auditLog = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(10_001),
    };
    const customer = { findMany: jest.fn().mockResolvedValue([]) };
    const repo = new AuditLogPrismaRepository({ auditLog, customer } as unknown as PrismaService);
    const page = await repo.list({ page: 1, limit: 20 });
    expect(auditLog.count.mock.calls[0][0].take).toBe(10_001);
    expect(page.total).toBe(10_000);
    auditLog.count.mockResolvedValue(42);
    expect((await repo.list({ page: 1, limit: 20 })).total).toBe(42);
  });

  it('reads, writes and clears a capability override', async () => {
    const capabilityOverride = {
      findMany: jest.fn().mockResolvedValue([
        {
          capability: 'staffAdmin',
          roles: ['SUPER_ADMIN'],
          updatedBy: 'admin-1',
          updatedAt: new Date('2026-01-01'),
        },
      ]),
      upsert: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    };
    const repo = new CapabilityOverridePrismaRepository({
      capabilityOverride,
    } as unknown as PrismaService);

    expect(await repo.listAll()).toEqual([
      {
        capability: 'staffAdmin',
        roles: ['SUPER_ADMIN'],
        updatedBy: 'admin-1',
        updatedAt: new Date('2026-01-01'),
      },
    ]);
    expect(capabilityOverride.findMany).toHaveBeenCalledWith({ orderBy: { capability: 'asc' } });

    await repo.upsert('staffAdmin', ['SUPER_ADMIN'] as never, 'admin-1');
    expect(capabilityOverride.upsert).toHaveBeenCalledWith({
      where: { capability: 'staffAdmin' },
      create: { capability: 'staffAdmin', roles: ['SUPER_ADMIN'], updatedBy: 'admin-1' },
      update: { roles: ['SUPER_ADMIN'], updatedBy: 'admin-1' },
    });

    // Resetting a capability that was never overridden is a no-op, not a 404.
    await repo.remove('never-set');
    expect(capabilityOverride.deleteMany).toHaveBeenCalledWith({
      where: { capability: 'never-set' },
    });
  });

  it('applies a batch of matrix edits inside one transaction', async () => {
    const capabilityOverride = {
      upsert: jest.fn().mockReturnValue('upsert-op'),
      deleteMany: jest.fn().mockReturnValue('delete-op'),
    };
    const $transaction = jest.fn().mockResolvedValue([]);
    const repo = new CapabilityOverridePrismaRepository({
      capabilityOverride,
      $transaction,
    } as unknown as PrismaService);

    await repo.applyAll(
      [
        { capability: 'staffAdmin', roles: ['SUPER_ADMIN'] as never },
        { capability: 'approvals', roles: null },
      ],
      'admin-1',
    );

    // ONE transaction, both operations inside it: a rejection cannot leave the first
    // capability written and the second not.
    expect($transaction).toHaveBeenCalledTimes(1);
    expect($transaction.mock.calls[0][0]).toEqual(['upsert-op', 'delete-op']);
    expect(capabilityOverride.upsert).toHaveBeenCalledWith({
      where: { capability: 'staffAdmin' },
      create: { capability: 'staffAdmin', roles: ['SUPER_ADMIN'], updatedBy: 'admin-1' },
      update: { roles: ['SUPER_ADMIN'], updatedBy: 'admin-1' },
    });
    expect(capabilityOverride.deleteMany).toHaveBeenCalledWith({
      where: { capability: 'approvals' },
    });
  });

  it('does not open a transaction for an empty batch', async () => {
    const $transaction = jest.fn();
    const repo = new CapabilityOverridePrismaRepository({
      capabilityOverride: {},
      $transaction,
    } as unknown as PrismaService);

    await repo.applyAll([], null);
    expect($transaction).not.toHaveBeenCalled();
  });
});
