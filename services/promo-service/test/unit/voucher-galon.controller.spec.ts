import { AuthenticatedUser } from '@hydromart/platform';

import { VoucherService } from '../../src/application/services/voucher.service';
import {
  CreateVoucherDto,
  InternalQuoteVoucherDto,
  QuoteVoucherDto,
  RedeemVoucherDto,
  UpdateVoucherDto,
} from '../../src/modules/dto/voucher.dto';
import { VoucherController } from '../../src/modules/voucher.controller';

const user = { sub: 'cust-1' } as AuthenticatedUser;
const lines = [{ productId: 'p-1', lineTotal: 16000, quantity: 2, unitPrice: 8000 }];
const mapped = [{ productId: 'p-1', categoryId: null, lineTotal: 16000, quantity: 2, unitPrice: 8000 }];

describe('VoucherController · galon ke-6', () => {
  const vouchers = {
    quote: jest.fn().mockResolvedValue({ discount: 8000 }),
    redeem: jest.fn().mockResolvedValue({ discountApplied: 8000 }),
    create: jest.fn().mockResolvedValue({ id: 'v1' }),
    update: jest.fn().mockResolvedValue({ id: 'v1' }),
    getById: jest.fn().mockResolvedValue({ id: 'v1', depotId: null }),
    myVouchers: jest.fn().mockResolvedValue([]),
    grantMilestones: jest.fn().mockResolvedValue({ vouchers: 1, candidates: 3, granted: 2 }),
  };
  const controller = new VoucherController(vouchers as unknown as VoucherService);
  afterEach(() => jest.clearAllMocks());

  it('passes quantity and unitPrice through on the customer quote, with no channel', async () => {
    await controller.quote(user, { code: 'G', subtotal: 16000, lines } as unknown as QuoteVoucherDto);
    expect(vouchers.quote).toHaveBeenCalledWith('G', 'cust-1', 16000, 0, undefined, mapped);
  });

  it("marks the till's quote as COUNTER so an app-only voucher is refused", async () => {
    await controller.quoteFor({ code: 'G', customerId: 'b-1', subtotal: 16000, lines } as unknown as InternalQuoteVoucherDto);
    expect(vouchers.quote).toHaveBeenCalledWith('G', 'b-1', 16000, 0, undefined, mapped, 'COUNTER');
  });

  it('passes the redeem channel on, and leaves it undefined for a legacy caller', async () => {
    await controller.redeem({ code: 'G', customerId: 'c', orderId: 'o', subtotal: 16000, lines, channel: 'APP' } as unknown as RedeemVoucherDto);
    expect(vouchers.redeem).toHaveBeenLastCalledWith('G', 'c', 'o', 16000, 0, undefined, mapped, 'APP');
    await controller.redeem({ code: 'G', customerId: 'c', orderId: 'o', subtotal: 16000 } as unknown as RedeemVoucherDto);
    expect(vouchers.redeem).toHaveBeenLastCalledWith('G', 'c', 'o', 16000, 0, undefined, undefined, undefined);
  });

  it('create and update carry appOnly and the threshold (null on create when absent)', async () => {
    await controller.create({ code: 'GALON6JTW', discountType: 'FREE_UNIT', value: 1, appOnly: true, grantAfterAppGallons: 5 } as unknown as CreateVoucherDto);
    expect(vouchers.create).toHaveBeenCalledWith(expect.objectContaining({ appOnly: true, grantAfterAppGallons: 5 }));
    await controller.create({ code: 'HEMAT10', discountType: 'PERCENTAGE', value: 10 } as unknown as CreateVoucherDto);
    expect(vouchers.create).toHaveBeenLastCalledWith(expect.objectContaining({ grantAfterAppGallons: null }));
    await controller.update('v1', { appOnly: false, grantAfterAppGallons: null } as unknown as UpdateVoucherDto);
    expect(vouchers.update).toHaveBeenCalledWith(
      'v1',
      expect.objectContaining({ appOnly: false, grantAfterAppGallons: null }),
      undefined,
    );
  });

  it('update passes a numeric threshold with appOnly true', async () => {
    await controller.update('v1', { appOnly: true, grantAfterAppGallons: 5 } as unknown as UpdateVoucherDto);
    expect(vouchers.update).toHaveBeenCalledWith(
      'v1',
      expect.objectContaining({ appOnly: true, grantAfterAppGallons: 5 }),
      undefined,
    );
  });

  it('milestone-grants runs the sweep with the current time and returns its counts', async () => {
    await expect(controller.milestoneGrants()).resolves.toEqual({ vouchers: 1, candidates: 3, granted: 2 });
    expect(vouchers.grantMilestones).toHaveBeenCalledWith(expect.any(Date));
  });

  it('the wallet shows FREE_UNIT only to a client that sends supports=FREE_UNIT', async () => {
    await controller.myVouchers(user, { supports: 'FREE_UNIT' });
    expect(vouchers.myVouchers).toHaveBeenLastCalledWith('cust-1', false);
    await controller.myVouchers(user, { supports: 'FOO,FREE_UNIT' });
    expect(vouchers.myVouchers).toHaveBeenLastCalledWith('cust-1', false);
    await controller.myVouchers(user, { supports: 'FOO' });
    expect(vouchers.myVouchers).toHaveBeenLastCalledWith('cust-1', true);
    await controller.myVouchers(user, {});
    expect(vouchers.myVouchers).toHaveBeenLastCalledWith('cust-1', true);
    await controller.myVouchers(user, undefined);
    expect(vouchers.myVouchers).toHaveBeenLastCalledWith('cust-1', true);
  });
});
