import { plainToInstance } from 'class-transformer';

import { VoucherController } from '../../src/modules/voucher.controller';
import { VoucherService } from '../../src/application/services/voucher.service';
import {
  BrowseQueryDto,
  CreateVoucherDto,
  GrantVoucherDto,
  QuoteVoucherDto,
  RedeemVoucherDto,
  ReleaseVoucherDto,
  UpdateVoucherDto,
} from '../../src/modules/dto/voucher.dto';
import { AuthenticatedUser } from '@hydromart/platform';

const user = { sub: 'user-1' } as AuthenticatedUser;

describe('VoucherController', () => {
  const vouchers = {
    browse: jest.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 }),
    burnSummary: jest.fn().mockResolvedValue({ totalUsed: 0, byVoucher: {} }),
    myVouchers: jest.fn(),
    quote: jest.fn().mockResolvedValue({ discount: 1000 }),
    redeem: jest.fn().mockResolvedValue({ discount: 1000, usageId: 'u1' }),
    create: jest.fn().mockResolvedValue({ id: 'v1' }),
    grant: jest.fn().mockResolvedValue({ voucher: { id: 'v1' }, granted: true }),
    notifyExpiring: jest.fn().mockResolvedValue({ notified: 2, skipped: 0, failed: 0, ok: true }),
    update: jest.fn().mockResolvedValue({ id: 'v1' }),
    deactivate: jest.fn().mockResolvedValue({ id: 'v1', active: false }),
    getByCode: jest.fn().mockResolvedValue({ id: 'v1', code: 'HEMAT' }),
    previewByCode: jest.fn().mockResolvedValue({ code: 'HEMAT' }),
    getById: jest.fn().mockResolvedValue({ id: 'v1', depotId: null }),
  };
  const controller = new VoucherController(vouchers as unknown as VoucherService);

  afterEach(() => jest.clearAllMocks());

  it('browse delegates page/limit and forces includeInactive=false', async () => {
    await controller.browse(
      { page: 2, limit: 10 } as unknown as BrowseQueryDto,
      { sub: 'hq-1', role: 'HEAD_OFFICE' } as unknown as AuthenticatedUser,
    );
    // Head office is network-wide, so the scope it passes is "no filter".
    expect(vouchers.browse).toHaveBeenCalledWith(2, 10, false, undefined, { active: undefined, q: undefined });
  });

  // `voucherRead` admits MANAGER, a depot-scoped role: the list used to hand a manager every
  // depot's vouchers, with their budget caps and usage counters.
  it('browse passes the status and the search on to the list', async () => {
    await controller.browse(
      { page: 1, limit: 20, status: 'inactive', q: 'HEMAT' } as unknown as BrowseQueryDto,
      { sub: 'hq-1', role: 'HEAD_OFFICE' } as unknown as AuthenticatedUser,
    );
    expect(vouchers.browse).toHaveBeenCalledWith(1, 20, false, undefined, { active: false, q: 'HEMAT' });
  });

  it('update passes a change of audience on (it used to be dropped)', async () => {
    await controller.update('v1', { audience: 'GRANTED' } as unknown as UpdateVoucherDto);
    expect(vouchers.update).toHaveBeenCalledWith('v1', expect.objectContaining({ audience: 'GRANTED' }), undefined);
  });

  it("browse narrows a manager's list to the depots they are responsible for", async () => {
    await controller.browse(
      { page: 1, limit: 20 } as unknown as BrowseQueryDto,
      {
        sub: 'mgr-1',
        role: 'MANAGER',
        depotId: 'd-1',
        depotIds: ['d-1', 'd-2'],
      } as unknown as AuthenticatedUser,
    );
    expect(vouchers.browse).toHaveBeenCalledWith(1, 20, false, ['d-1', 'd-2'], {
      active: undefined,
      q: undefined,
    });
  });

  it('browse refuses a scoped account that is responsible for no depot', () => {
    expect(() =>
      controller.browse(
        {} as unknown as BrowseQueryDto,
        {
          sub: 'mgr-2',
          role: 'MANAGER',
          depotId: null,
          depotIds: [],
        } as unknown as AuthenticatedUser,
      ),
    ).toThrow();
    expect(vouchers.browse).not.toHaveBeenCalled();
  });

  // `voucherRead` admits MANAGER, a depot-scoped role: the summary is narrowed to the caller's
  // depots, and only a network-wide role gets the whole network.
  it('burnSummary reads the whole network for head office', async () => {
    await controller.burnSummary({
      sub: 'hq-1',
      role: 'HEAD_OFFICE',
    } as unknown as AuthenticatedUser);
    expect(vouchers.burnSummary).toHaveBeenCalledWith(undefined);
  });

  it('burnSummary narrows a manager to the depots they are responsible for', async () => {
    await controller.burnSummary({
      sub: 'mgr-1',
      role: 'MANAGER',
      depotId: 'd-1',
      depotIds: ['d-1', 'd-2'],
    } as unknown as AuthenticatedUser);
    expect(vouchers.burnSummary).toHaveBeenCalledWith(['d-1', 'd-2']);
  });

  it('burnSummary refuses a scoped account that is responsible for no depot', () => {
    expect(() =>
      controller.burnSummary({
        sub: 'mgr-2',
        role: 'MANAGER',
        depotId: null,
        depotIds: [],
      } as unknown as AuthenticatedUser),
    ).toThrow();
    expect(vouchers.burnSummary).not.toHaveBeenCalled();
  });

  it('myVouchers maps the wallet through MyVoucherDto.from', async () => {
    vouchers.myVouchers.mockResolvedValue([
      {
        status: 'ACTIVE',
        voucher: {
          code: 'HEMAT',
          description: 'desc',
          discountType: 'PERCENT',
          value: 10,
          minSpend: 50000,
          maxDiscount: 20000,
          validUntil: new Date('2026-02-01T00:00:00.000Z'),
          productId: 'p-1',
          categoryId: null,
        },
      },
    ]);
    const result = await controller.myVouchers(user);
    expect(vouchers.myVouchers).toHaveBeenCalledWith('user-1', true);
    expect(result).toEqual([
      {
        code: 'HEMAT',
        description: 'desc',
        discountType: 'PERCENT',
        value: 10,
        minSpend: 50000,
        maxDiscount: 20000,
        validUntil: new Date('2026-02-01T00:00:00.000Z'),
        productId: 'p-1',
        categoryId: null,
        productIds: [],
        minUnits: null,
        status: 'ACTIVE',
      },
    ]);
  });

  it('quote passes the shippingFee through when provided', async () => {
    await controller.quote(user, {
      code: 'HEMAT',
      subtotal: 100000,
      shippingFee: 5000,
    } as unknown as QuoteVoucherDto);
    expect(vouchers.quote).toHaveBeenCalledWith(
      'HEMAT',
      'user-1',
      100000,
      5000,
      undefined,
      undefined,
    );
  });

  // Counter sale: the caller is the cashier, so the wallet being quoted must be named
  // explicitly. Falling back to the token here would price the cashier's own vouchers.
  it('quoteFor prices the named customer, not the caller', async () => {
    await controller.quoteFor({
      code: 'HEMAT',
      customerId: 'buyer-9',
      subtotal: 100000,
    } as unknown as QuoteVoucherDto & { customerId: string });
    expect(vouchers.quote).toHaveBeenCalledWith(
      'HEMAT',
      'buyer-9',
      100000,
      0,
      undefined,
      undefined,
      'COUNTER',
    );
  });

  it('quoteFor passes the shippingFee through when provided', async () => {
    await controller.quoteFor({
      code: 'HEMAT',
      customerId: 'buyer-9',
      subtotal: 100000,
      shippingFee: 5000,
    } as unknown as QuoteVoucherDto & { customerId: string });
    expect(vouchers.quote).toHaveBeenCalledWith(
      'HEMAT',
      'buyer-9',
      100000,
      5000,
      undefined,
      undefined,
      'COUNTER',
    );
  });

  it('quote defaults shippingFee to 0 when omitted', async () => {
    await controller.quote(user, {
      code: 'HEMAT',
      subtotal: 100000,
    } as unknown as QuoteVoucherDto);
    expect(vouchers.quote).toHaveBeenCalledWith('HEMAT', 'user-1', 100000, 0, undefined, undefined);
  });

  it('redeem passes the shippingFee through when provided', async () => {
    await controller.redeem({
      code: 'HEMAT',
      customerId: 'c1',
      orderId: 'o1',
      subtotal: 100000,
      shippingFee: 5000,
    } as unknown as RedeemVoucherDto);
    expect(vouchers.redeem).toHaveBeenCalledWith(
      'HEMAT',
      'c1',
      'o1',
      100000,
      5000,
      undefined,
      undefined,
      undefined,
    );
  });

  it('redeem defaults shippingFee to 0 when omitted', async () => {
    await controller.redeem({
      code: 'HEMAT',
      customerId: 'c1',
      orderId: 'o1',
      subtotal: 100000,
    } as unknown as RedeemVoucherDto);
    expect(vouchers.redeem).toHaveBeenCalledWith(
      'HEMAT',
      'c1',
      'o1',
      100000,
      0,
      undefined,
      undefined,
      undefined,
    );
  });

  /*
   * CA-2-65: the depot has to reach the service, not merely sit in the DTO. Optional
   * parameters are exactly where a value gets dropped without the type system noticing.
   */
  it('passes the depot through on quote and redeem', async () => {
    await controller.quote(user, {
      code: 'HEMAT',
      subtotal: 100000,
      depotId: 'd-1',
    } as unknown as QuoteVoucherDto);
    expect(vouchers.quote).toHaveBeenLastCalledWith('HEMAT', 'user-1', 100000, 0, 'd-1', undefined);

    await controller.redeem({
      code: 'HEMAT',
      customerId: 'c1',
      orderId: 'o1',
      subtotal: 100000,
      depotId: 'd-1',
    } as never);
    expect(vouchers.redeem).toHaveBeenLastCalledWith(
      'HEMAT',
      'c1',
      'o1',
      100000,
      0,
      'd-1',
      undefined,
      undefined,
    );
  });

  it('passes basket lines through on quote, quoteFor and redeem, defaulting a missing categoryId to null', async () => {
    const lines = [
      { productId: 'p-1', lineTotal: 40000 },
      { productId: 'p-2', categoryId: 'c-1', lineTotal: 10000 },
    ];
    const mapped = [
      { productId: 'p-1', categoryId: null, lineTotal: 40000 },
      { productId: 'p-2', categoryId: 'c-1', lineTotal: 10000 },
    ];
    await controller.quote(user, {
      code: 'HEMAT',
      subtotal: 50000,
      lines,
    } as unknown as QuoteVoucherDto);
    expect(vouchers.quote).toHaveBeenLastCalledWith('HEMAT', 'user-1', 50000, 0, undefined, mapped);

    await controller.quoteFor({
      code: 'HEMAT',
      customerId: 'b-1',
      subtotal: 50000,
      lines,
    } as never);
    expect(vouchers.quote).toHaveBeenLastCalledWith('HEMAT', 'b-1', 50000, 0, undefined, mapped, 'COUNTER');

    await controller.redeem({
      code: 'HEMAT',
      customerId: 'c1',
      orderId: 'o1',
      subtotal: 50000,
      lines,
    } as never);
    expect(vouchers.redeem).toHaveBeenLastCalledWith(
      'HEMAT',
      'c1',
      'o1',
      50000,
      0,
      undefined,
      mapped,
      undefined,
    );
  });

  it('create maps full dto and parses dates', async () => {
    await controller.create({
      code: 'HEMAT',
      description: 'desc',
      discountType: 'PERCENT',
      value: 10,
      minSpend: 50000,
      maxDiscount: 20000,
      validFrom: '2026-01-01T00:00:00.000Z',
      validUntil: '2026-02-01T00:00:00.000Z',
      usageLimit: 100,
      perCustomerLimit: 3,
      budgetCap: 1000000,
      active: true,
    } as unknown as CreateVoucherDto);
    expect(vouchers.create).toHaveBeenCalledWith({
      grantAfterAppGallons: null,
      productIds: undefined,
      minUnits: null,
      code: 'HEMAT',
      description: 'desc',
      discountType: 'PERCENT',
      value: 10,
      minSpend: 50000,
      maxDiscount: 20000,
      validFrom: new Date('2026-01-01T00:00:00.000Z'),
      validUntil: new Date('2026-02-01T00:00:00.000Z'),
      usageLimit: 100,
      perCustomerLimit: 3,
      budgetCap: 1000000,
      active: true,
      depotId: null,
    });
  });

  it('create applies null/zero/default fallbacks for omitted optional fields', async () => {
    await controller.create({
      code: 'BARE',
      discountType: 'FIXED',
      value: 5000,
      active: false,
    } as unknown as CreateVoucherDto);
    expect(vouchers.create).toHaveBeenCalledWith({
      grantAfterAppGallons: null,
      productIds: undefined,
      minUnits: null,
      code: 'BARE',
      description: null,
      discountType: 'FIXED',
      value: 5000,
      minSpend: 0,
      maxDiscount: null,
      validFrom: null,
      validUntil: null,
      usageLimit: null,
      perCustomerLimit: 1,
      budgetCap: null,
      active: false,
      depotId: null,
    });
  });

  // PRM-9: the grant no longer borrows the clicking staff member's token — the contact is
  // read by id under the internal key, so there is nothing to forward.
  it('grant passes the voucher and the customer, and nothing else', async () => {
    await controller.grant('v1', { customerId: 'c1' } as unknown as GrantVoucherDto);
    expect(vouchers.grant).toHaveBeenCalledWith('v1', 'c1');
  });

  it('notifyExpiring runs the hourly nudge for the current instant', async () => {
    await expect(controller.notifyExpiring()).resolves.toEqual({
      notified: 2,
      skipped: 0,
      failed: 0,
      ok: true,
    });
    expect(vouchers.notifyExpiring).toHaveBeenCalledWith(expect.any(Date));
  });

  it('update maps patch and parses provided dates', async () => {
    await controller.update('v1', {
      description: 'new',
      value: 15,
      validFrom: '2026-03-01T00:00:00.000Z',
    } as unknown as UpdateVoucherDto);
    expect(vouchers.update).toHaveBeenCalledWith(
      'v1',
      {
        description: 'new',
        discountType: undefined,
        value: 15,
        minSpend: undefined,
        maxDiscount: undefined,
        validFrom: new Date('2026-03-01T00:00:00.000Z'),
        validUntil: undefined,
        usageLimit: undefined,
        perCustomerLimit: undefined,
        active: undefined,
        // CA-2-53: the version travels beside the body; this call names none.
      },
      undefined,
    );
  });

  it('deactivate delegates with the id', async () => {
    await controller.deactivate('v1');
    expect(vouchers.deactivate).toHaveBeenCalledWith('v1');
  });

  // PRM-7: the public route answers a PREVIEW, not the stored row. It used to hand a draft
  // campaign, its budget cap and its usage counters to anybody who guessed a code.
  it('getByCode answers the public preview, not the row', async () => {
    await controller.getByCode('HEMAT');
    expect(vouchers.previewByCode).toHaveBeenCalledWith('HEMAT');
  });
});

describe('Voucher DTO @Type coercion', () => {
  it('coerces numeric string inputs to numbers', () => {
    const create = plainToInstance(CreateVoucherDto, {
      code: 'HEMAT',
      discountType: 'FIXED',
      value: '5000',
      minSpend: '1000',
      maxDiscount: '2000',
      usageLimit: '10',
      perCustomerLimit: '2',
      budgetCap: '9000',
    });
    expect(create.value).toBe(5000);
    expect(create.minSpend).toBe(1000);
    expect(create.maxDiscount).toBe(2000);
    expect(create.usageLimit).toBe(10);
    expect(create.perCustomerLimit).toBe(2);
    expect(create.budgetCap).toBe(9000);

    const quote = plainToInstance(QuoteVoucherDto, {
      code: 'X',
      subtotal: '100000',
      shippingFee: '5000',
    });
    expect(quote.subtotal).toBe(100000);
    expect(quote.shippingFee).toBe(5000);

    const redeem = plainToInstance(RedeemVoucherDto, {
      code: 'X',
      customerId: 'c1',
      orderId: 'o1',
      subtotal: '100000',
      shippingFee: '5000',
    });
    expect(redeem.subtotal).toBe(100000);

    const update = plainToInstance(UpdateVoucherDto, { value: '15', minSpend: '2000' });
    expect(update.value).toBe(15);

    const browse = plainToInstance(BrowseQueryDto, { page: '2', limit: '10' });
    expect(browse.page).toBe(2);
    expect(browse.limit).toBe(10);
  });

  /*
   * 2026-11-17 owner decision. The write routes checked `voucherWrite` and nothing else: a
   * MANAGER's code was spendable across the network, and the same manager could edit,
   * deactivate or hand out head office's campaign codes. A scoped author now writes for the
   * depots in their scope only; head office keeps the network.
   */
  describe('a depot-scoped author writes vouchers for their own depots only', () => {
    const vouchers = {
      create: jest.fn().mockResolvedValue({ id: 'v1' }),
      update: jest.fn().mockResolvedValue({ id: 'v1' }),
      deactivate: jest.fn().mockResolvedValue({ id: 'v1' }),
      grant: jest.fn().mockResolvedValue({ voucher: { id: 'v1' }, granted: true }),
      getById: jest.fn(),
    };
    const controller = new VoucherController(vouchers as unknown as VoucherService);
    afterEach(() => jest.clearAllMocks());
    const manager = {
      sub: 'mgr-1',
      role: 'MANAGER',
      depotId: 'd-1',
      depotIds: ['d-1', 'd-2'],
    } as unknown as AuthenticatedUser;
    const marketing = { sub: 'mkt-1', role: 'MARKETING' } as unknown as AuthenticatedUser;
    const dto = (o: Record<string, unknown> = {}) =>
      ({ code: 'DEPOT10', discountType: 'PERCENTAGE', value: 10, ...o }) as unknown as CreateVoucherDto;

    it('refuses a network voucher from a manager, and takes one for a depot in scope', async () => {
      expect(() => controller.create(dto(), manager)).toThrow(/hanya boleh mengakses depot/);
      expect(() => controller.create(dto({ depotId: 'd-9' }), manager)).toThrow();
      await controller.create(dto({ depotId: 'd-2' }), manager);
      expect(vouchers.create).toHaveBeenCalledWith(expect.objectContaining({ depotId: 'd-2' }));
    });

    it('still lets head office create a network voucher', async () => {
      await controller.create(dto(), marketing);
      expect(vouchers.create).toHaveBeenCalledWith(expect.objectContaining({ depotId: null }));
    });

    it("keeps a manager's hands off a network voucher: no edit, no deactivate, no grant", async () => {
      vouchers.getById.mockResolvedValue({ id: 'v1', depotId: null });
      await expect(controller.update('v1', {} as UpdateVoucherDto, manager)).rejects.toThrow();
      await expect(controller.deactivate('v1', manager)).rejects.toThrow();
      await expect(
        controller.grant('v1', { customerId: 'c1' } as GrantVoucherDto, manager),
      ).rejects.toThrow();
      expect(vouchers.update).not.toHaveBeenCalled();
      expect(vouchers.deactivate).not.toHaveBeenCalled();
      expect(vouchers.grant).not.toHaveBeenCalled();
    });

    it('lets a manager run a voucher of their own depot, but not move it to the network', async () => {
      vouchers.getById.mockResolvedValue({ id: 'v1', depotId: 'd-1' });
      await controller.deactivate('v1', manager);
      await controller.grant('v1', { customerId: 'c1' } as GrantVoucherDto, manager);
      await controller.update('v1', { value: 15 } as unknown as UpdateVoucherDto, manager);
      expect(vouchers.deactivate).toHaveBeenCalledWith('v1');
      expect(vouchers.grant).toHaveBeenCalledWith('v1', 'c1');
      await expect(
        controller.update('v1', { depotId: null } as unknown as UpdateVoucherDto, manager),
      ).rejects.toThrow();
    });
  });
});

describe('VoucherController.offer (HD-24)', () => {
  it('hands the code to the service', async () => {
    const offerByCode = jest.fn().mockResolvedValue({ code: 'HEMAT' });
    const c = new VoucherController({ offerByCode } as unknown as VoucherService);
    await expect(c.offer('HEMAT')).resolves.toEqual({ code: 'HEMAT' });
    expect(offerByCode).toHaveBeenCalledWith('HEMAT');
    expect(() => c.offer('x'.repeat(41))).toThrow('tidak valid');
    expect(() => c.offer('A B')).toThrow('tidak valid');
  });

  // CHK-1: a failed checkout names the voucher it tried, so the release can keep the order's
  // slot; a void sends the order id alone, and half a pair is treated as none.
  it('release passes the tried voucher on only when code and buyer both come', async () => {
    const release = jest.fn().mockResolvedValue({ released: false, discountReturned: 0 });
    const c = new VoucherController({ release } as unknown as VoucherService);
    const orderId = '11111111-1111-4111-8111-111111111111';
    const customerId = '22222222-2222-4222-8222-222222222222';

    await c.release({ orderId, voucherCode: 'HEMAT10', customerId } as ReleaseVoucherDto);
    await c.release({ orderId } as ReleaseVoucherDto);
    await c.release({ orderId, voucherCode: 'HEMAT10' } as ReleaseVoucherDto);

    expect(release.mock.calls).toEqual([
      [orderId, { code: 'HEMAT10', customerId }],
      [orderId, undefined],
      [orderId, undefined],
    ]);
  });
});
