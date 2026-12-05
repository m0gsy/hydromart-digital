import { VoucherRecord } from '../../src/application/ports/voucher.repository';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { VoucherPrismaRepository } from '../../src/infrastructure/prisma/voucher.prisma.repository';
import { DiscountType } from '../../src/domain/voucher';
import { InMemoryVoucherRepository } from '../support/fakes';

describe('VoucherPrismaRepository.findMilestoneVouchers', () => {
  const findMany = jest.fn();
  const repo = new VoucherPrismaRepository({ voucher: { findMany } } as unknown as PrismaService);
  beforeEach(() => findMany.mockReset());

  it('asks for active GRANTED vouchers with a threshold that have started and not ended', async () => {
    const now = new Date('2026-12-10T00:00:00.000Z');
    findMany.mockResolvedValue([]);
    await repo.findMilestoneVouchers(now);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        active: true,
        audience: 'GRANTED',
        grantAfterAppGallons: { not: null },
        validFrom: { lte: now },
        OR: [{ validUntil: null }, { validUntil: { gte: now } }],
      },
      orderBy: { createdAt: 'asc' },
    });
  });

  it('returns the rows as vouchers', async () => {
    findMany.mockResolvedValue([{ id: 'v1', code: 'GALON6JTW', discountType: 'FREE_UNIT', appOnly: true }]);
    const out = await repo.findMilestoneVouchers(new Date());
    expect(out).toEqual([{ id: 'v1', code: 'GALON6JTW', discountType: 'FREE_UNIT', appOnly: true }]);
  });
});

describe('InMemoryVoucherRepository.findMilestoneVouchers (the fake mirrors the query)', () => {
  const now = new Date('2026-12-10T00:00:00.000Z');
  const day = 86_400_000;
  const base = {
    description: 'Galon ke-6',
    discountType: DiscountType.FREE_UNIT,
    value: 1,
    minSpend: 0,
    maxDiscount: null,
    usageLimit: null,
    perCustomerLimit: 1,
    audience: 'GRANTED' as const,
    grantAfterAppGallons: 5,
    validFrom: new Date(now.getTime() - day),
    validUntil: null as Date | null,
  };
  const codes = async (repo: InMemoryVoucherRepository): Promise<string[]> =>
    (await repo.findMilestoneVouchers(now)).map((v: VoucherRecord) => v.code);

  it('defaults the new fields on create', async () => {
    const repo = new InMemoryVoucherRepository();
    const v = await repo.create({ ...base, code: 'D', grantAfterAppGallons: undefined });
    expect(v.appOnly).toBe(false);
    expect(v.grantAfterAppGallons).toBeNull();
  });

  it('keeps a matching voucher, open-ended or ending exactly now', async () => {
    const repo = new InMemoryVoucherRepository();
    await repo.create({ ...base, code: 'OPEN', appOnly: true });
    await repo.create({ ...base, code: 'EDGE', validUntil: now, validFrom: now });
    expect(await codes(repo)).toEqual(['OPEN', 'EDGE']);
  });

  it('drops inactive, PUBLIC, no-threshold, not-started, no-start and ended vouchers', async () => {
    const repo = new InMemoryVoucherRepository();
    await repo.create({ ...base, code: 'OFF', active: false });
    await repo.create({ ...base, code: 'PUB', audience: 'PUBLIC' });
    await repo.create({ ...base, code: 'NOTH', grantAfterAppGallons: null });
    await repo.create({ ...base, code: 'FUT', validFrom: new Date(now.getTime() + day) });
    await repo.create({ ...base, code: 'NOSTART', validFrom: null });
    await repo.create({ ...base, code: 'ENDED', validUntil: new Date(now.getTime() - 1) });
    expect(await codes(repo)).toEqual([]);
  });
});
