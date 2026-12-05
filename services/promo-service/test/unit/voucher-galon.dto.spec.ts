import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import {
  CreateVoucherDto,
  InternalQuoteVoucherDto,
  MyVouchersQueryDto,
  QuoteVoucherDto,
  RedeemVoucherDto,
  UpdateVoucherDto,
  VoucherLineDto,
} from '../../src/modules/dto/voucher.dto';

const PIPE = { whitelist: true, forbidNonWhitelisted: true } as const;
const UUID = '0a1b2c3d-1111-4222-8333-444455556666';
const problems = async (cls: new () => object, body: object): Promise<string[]> =>
  (await validate(plainToInstance(cls, body), PIPE)).map((e) => e.property);

describe('VoucherLineDto', () => {
  const base = { productId: UUID, lineTotal: 16000 };
  it('accepts quantity and unitPrice', async () => {
    expect(await problems(VoucherLineDto, { ...base, quantity: 2, unitPrice: 8000 })).toEqual([]);
    expect(await problems(VoucherLineDto, { ...base, quantity: 1, unitPrice: 0 })).toEqual([]);
  });
  it('refuses a zero quantity and a negative or fractional price', async () => {
    expect(await problems(VoucherLineDto, { ...base, quantity: 0 })).toEqual(['quantity']);
    expect(await problems(VoucherLineDto, { ...base, unitPrice: -1 })).toEqual(['unitPrice']);
    expect(await problems(VoucherLineDto, { ...base, unitPrice: 7.5 })).toEqual(['unitPrice']);
  });
});

describe('RedeemVoucherDto.channel', () => {
  const base = { code: 'GALON6JTW', customerId: UUID, orderId: UUID, subtotal: 16000 };
  it('takes APP, COUNTER or nothing, and refuses anything else', async () => {
    expect(await problems(RedeemVoucherDto, { ...base, channel: 'APP' })).toEqual([]);
    expect(await problems(RedeemVoucherDto, { ...base, channel: 'COUNTER' })).toEqual([]);
    expect(await problems(RedeemVoucherDto, base)).toEqual([]);
    expect(await problems(RedeemVoucherDto, { ...base, channel: 'WEB' })).toEqual(['channel']);
  });
});

describe('MyVouchersQueryDto.supports', () => {
  it('is optional, takes a comma list with unknown tokens, and refuses more than 64 characters', async () => {
    expect(await problems(MyVouchersQueryDto, {})).toEqual([]);
    expect(await problems(MyVouchersQueryDto, { supports: 'FREE_UNIT' })).toEqual([]);
    expect(await problems(MyVouchersQueryDto, { supports: 'FOO,FREE_UNIT,BAR' })).toEqual([]);
    expect(await problems(MyVouchersQueryDto, { supports: 'A'.repeat(64) })).toEqual([]);
    expect(await problems(MyVouchersQueryDto, { supports: 'A'.repeat(65) })).toEqual(['supports']);
    expect(await problems(MyVouchersQueryDto, { supports: 7 })).toEqual(['supports']);
  });
});

describe('CreateVoucherDto · galon ke-6 fields', () => {
  const base = { code: 'GALON6JTW', discountType: 'FREE_UNIT', value: 1 };
  it('accepts FREE_UNIT, appOnly and a threshold of 1..1000 (or null)', async () => {
    expect(await problems(CreateVoucherDto, { ...base, appOnly: true, grantAfterAppGallons: 5 })).toEqual([]);
    expect(await problems(CreateVoucherDto, { ...base, grantAfterAppGallons: 1000 })).toEqual([]);
    expect(await problems(CreateVoucherDto, { ...base, grantAfterAppGallons: null })).toEqual([]);
  });
  it('refuses a threshold outside 1..1000 and a non-boolean appOnly', async () => {
    expect(await problems(CreateVoucherDto, { ...base, grantAfterAppGallons: 0 })).toEqual(['grantAfterAppGallons']);
    expect(await problems(CreateVoucherDto, { ...base, grantAfterAppGallons: 1001 })).toEqual(['grantAfterAppGallons']);
    expect(await problems(CreateVoucherDto, { ...base, appOnly: 'yes' })).toEqual(['appOnly']);
  });
});

describe('deploy order: the old order-service body still validates', () => {
  const oldLines = [{ productId: UUID, categoryId: null, lineTotal: 16000 }];
  it('redeem and both quotes accept lines without quantity/unitPrice and no channel', async () => {
    expect(
      await problems(RedeemVoucherDto, { code: 'G', customerId: UUID, orderId: UUID, subtotal: 16000, lines: oldLines }),
    ).toEqual([]);
    expect(await problems(QuoteVoucherDto, { code: 'G', subtotal: 16000, lines: oldLines })).toEqual([]);
    expect(
      await problems(InternalQuoteVoucherDto, { code: 'G', customerId: UUID, subtotal: 16000, lines: oldLines }),
    ).toEqual([]);
  });
  it('a line with quantity 0 is rejected', async () => {
    expect(
      await problems(QuoteVoucherDto, { code: 'G', subtotal: 16000, lines: [{ ...oldLines[0], quantity: 0 }] }),
    ).toEqual(['lines']);
  });
});

describe('UpdateVoucherDto · galon ke-6 fields', () => {
  it('accepts appOnly and a threshold, refuses a threshold of 0', async () => {
    expect(await problems(UpdateVoucherDto, { appOnly: true, grantAfterAppGallons: 5 })).toEqual([]);
    expect(await problems(UpdateVoucherDto, { grantAfterAppGallons: 0 })).toEqual(['grantAfterAppGallons']);
  });
});
