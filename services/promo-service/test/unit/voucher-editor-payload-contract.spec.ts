import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { CreateVoucherDto, UpdateVoucherDto } from '../../src/modules/dto/voucher.dto';

// `require`, not `import`: a static import pulls the web file into this service's TS program (TS6059).
interface VoucherFormShape { [field: string]: unknown }
// eslint-disable-next-line @typescript-eslint/no-var-requires
const web = require('../../../../apps/web/src/lib/voucher-form') as {
  emptyVoucherForm: (depotId?: string) => VoucherFormShape;
  voucherFormToPayload: (f: VoucherFormShape, mode: 'create' | 'edit') => Record<string, unknown>;
};

const PIPE = { whitelist: true, forbidNonWhitelisted: true } as const;
const U = '0a1b2c3d-1111-4222-8333-444455556666';
const base = (over: VoucherFormShape): VoucherFormShape => ({ ...web.emptyVoucherForm(), ...over });
const CASES: [string, VoucherFormShape][] = [
  ['percentage', base({ code: 'HEMAT10', value: '10', maxDiscount: '20000' })],
  ['free shipping', base({ code: 'ONGKIR1', discountType: 'FREE_SHIPPING' })],
  [
    'galon ke-6',
    base({
      code: 'GALON6JTW', discountType: 'FREE_UNIT', value: '1', productIds: [U], audience: 'GRANTED',
      validFrom: '2026-12-05', appOnly: true, grantAfterAppGallons: '5', depotId: U,
    }),
  ],
  [
    'beli 1 gratis 1, two products',
    base({
      code: 'BELI1GRATIS1', discountType: 'FREE_UNIT', value: '1', minUnits: '2',
      productIds: [U, '0a1b2c3d-1111-4222-8333-444455557777'],
    }),
  ],
];
const errorsOf = async (cls: new () => object, body: object): Promise<string[]> =>
  (await validate(plainToInstance(cls, body), PIPE)).map(
    (e) => `${e.property}: ${Object.values(e.constraints ?? {}).join(', ')}`,
  );

describe('what the voucher editor sends is accepted by the API', () => {
  it.each(CASES)('CREATE %s passes CreateVoucherDto', async (_n, f) => {
    expect(await errorsOf(CreateVoucherDto, web.voucherFormToPayload(f, 'create'))).toEqual([]);
  });
  it.each(CASES)('EDIT %s passes UpdateVoucherDto (with seenUpdatedAt)', async (_n, f) => {
    const body = { ...web.voucherFormToPayload(f, 'edit'), seenUpdatedAt: '2026-01-01T00:00:00.000Z' };
    expect(await errorsOf(UpdateVoucherDto, body)).toEqual([]);
  });
});
