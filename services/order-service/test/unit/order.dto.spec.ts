import { plainToInstance } from 'class-transformer';

import { BadRequestException } from '@nestjs/common';

import { GlobalValidationPipe } from '@hydromart/platform';

import { SaveMeterReadingDto } from '../../src/modules/dto/meter-reading.dto';
import { validate } from 'class-validator';

import {
  ChangeSubscriptionAddressDto,
  CheckoutDto,
  CounterQuoteDto,
  CreateSubscriptionDto,
  ListOrdersQueryDto,
  OrderValueBatchDto,
  PickupHandoverDto,
  RescheduleOrderDto,
  SubscriptionReroutePreviewDto,
  TaxPreviewQueryDto,
  WalkInLineDto,
  WalkInSaleDto,
} from '../../src/modules/dto/order.dto';
import { SetCartItemQuantityDto } from '../../src/modules/dto/cart.dto';

describe('OrderValueBatchDto', () => {
  const id = '00000000-0000-4000-8000-000000000001';

  it('accepts 1-500 unique order UUIDs', async () => {
    const dto = plainToInstance(OrderValueBatchDto, { orderIds: [id] });
    expect(await validate(dto)).toEqual([]);
  });

  it.each([
    { orderIds: [] },
    { orderIds: ['not-a-uuid'] },
    { orderIds: [id, id] },
    {
      orderIds: Array.from(
        { length: 501 },
        (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      ),
    },
  ])('rejects invalid, duplicate, empty, or oversized input', async (body) => {
    expect(await validate(plainToInstance(OrderValueBatchDto, body))).not.toEqual([]);
  });
});

// Query strings and JSON bodies arrive as strings/plain objects; the @Type() factories are what
// turn them into numbers and nested class instances before class-validator sees them. Without a
// transform the decorators never run, so these are asserted on the transformed shape.
describe('request payload transforms', () => {
  const id = '00000000-0000-4000-8000-000000000001';

  it('coerces paging query strings to integers', async () => {
    const dto = plainToInstance(ListOrdersQueryDto, { page: '3', limit: '50' });
    expect(dto).toMatchObject({ page: 3, limit: 50 });
    expect(await validate(dto)).toEqual([]);
  });

  // ?unrouted=true arrives as a string; anything else must stay false so the tray
  // is never opened by accident.
  it.each([
    [{ unrouted: 'true' }, true],
    [{ unrouted: true }, true],
    [{ unrouted: 'false' }, false],
    [{ unrouted: '1' }, false],
  ])('reads the unrouted flag from %p', async (raw, expected) => {
    const dto = plainToInstance(ListOrdersQueryDto, raw);
    expect(dto.unrouted).toBe(expected);
    expect(await validate(dto)).toEqual([]);
  });

  it('coerces a cart quantity string to an integer', async () => {
    const dto = plainToInstance(SetCartItemQuantityDto, { quantity: '4' });
    expect(dto.quantity).toBe(4);
    expect(await validate(dto)).toEqual([]);
  });

  it('builds the nested delivery address of a subscription', async () => {
    const dto = plainToInstance(CreateSubscriptionDto, {
      productId: id,
      quantity: 2,
      frequency: 'WEEKLY',
      firstDeliveryAt: '2026-08-01T00:00:00.000Z',
      deliveryAddress: {
        recipientName: 'Budi',
        phone: '081234567890',
        addressLine: 'Jl. Merdeka 10',
        city: 'Bandung',
        province: 'Jawa Barat',
      },
    });
    expect(dto.deliveryAddress.city).toBe('Bandung');
    expect(await validate(dto)).toEqual([]);
  });

  it('builds walk-in sale lines and coerces their quantities', async () => {
    const dto = plainToInstance(WalkInSaleDto, {
      depotId: id,
      lines: [{ productId: id, quantity: '2' }],
    });
    expect(dto.lines[0].quantity).toBe(2);
    expect(await validate(dto)).toEqual([]);
  });
});

describe("WalkInSaleDto · the cashier's note", () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const sale = (extra: Record<string, unknown> = {}) =>
    plainToInstance(WalkInSaleDto, { depotId: id, lines: [{ productId: id, quantity: 1 }], ...extra });

  it('is optional', async () => {
    expect(await validate(sale())).toEqual([]);
  });

  it('accepts a note up to 255 characters', async () => {
    expect(await validate(sale({ counterNote: 'a'.repeat(255) }))).toEqual([]);
  });

  it('refuses a longer one, and a non-string', async () => {
    expect((await validate(sale({ counterNote: 'a'.repeat(256) }))).some((e) => e.property === 'counterNote')).toBe(true);
    expect((await validate(sale({ counterNote: 42 }))).some((e) => e.property === 'counterNote')).toBe(true);
  });
});

/*
 * The raw-water intake pair arrives from a form as strings. Both `@Type(() => Number)`
 * arrows have to run, or a reading typed at the tank is validated as text and stored as a
 * number nobody checked.
 */
describe('SaveMeterReadingDto — the optional intake pair', () => {
  it('coerces both intake readings and accepts three decimals', async () => {
    const dto = plainToInstance(SaveMeterReadingDto, {
      readingDate: '2026-08-14',
      sourceOpeningM3: '500.125',
      sourceClosingM3: '504',
    });
    expect(dto.sourceOpeningM3).toBeCloseTo(500.125);
    expect(dto.sourceClosingM3).toBe(504);
    const errors = await validate(dto);
    expect(errors.filter((e) => e.property.startsWith('source'))).toEqual([]);
  });

  it('rejects an intake reading with more precision than the meter has', async () => {
    const dto = plainToInstance(SaveMeterReadingDto, {
      readingDate: '2026-08-14',
      sourceClosingM3: '504.12345',
    });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'sourceClosingM3')).toBe(true);
  });

  // #24: tank level at opening/closing, 0..100%.
  it('coerces both tank-level percentages and enforces the 0..100 bound', async () => {
    const dto = plainToInstance(SaveMeterReadingDto, {
      readingDate: '2026-08-14',
      openingTankPct: '72.5',
      closingTankPct: '65',
    });
    expect(dto.openingTankPct).toBeCloseTo(72.5);
    expect(dto.closingTankPct).toBe(65);
    const errors = await validate(dto);
    expect(errors.filter((e) => e.property.endsWith('TankPct'))).toEqual([]);

    const tooHigh = plainToInstance(SaveMeterReadingDto, {
      readingDate: '2026-08-14',
      openingTankPct: '101',
    });
    expect((await validate(tooHigh)).some((e) => e.property === 'openingTankPct')).toBe(true);
  });
});

// C11: a counter sale (and its quote) MAY carry a delivery address — nested so a bad
// street still reports on the field the cashier actually typed, not a vague top-level error.
describe('deliveryAddress nesting (WalkInSaleDto / CounterQuoteDto)', () => {
  const DEPOT = '00000000-0000-4000-8000-000000000009';
  const badAddress = { recipientName: '', phone: '', addressLine: '', city: '' };

  it('WalkInSaleDto validates a nested deliveryAddress, not just its presence', async () => {
    const dto = plainToInstance(WalkInSaleDto, {
      depotId: DEPOT,
      lines: [],
      deliveryAddress: badAddress,
    });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'deliveryAddress')).toBe(true);
  });

  it('CounterQuoteDto validates a nested deliveryAddress, not just its presence', async () => {
    const dto = plainToInstance(CounterQuoteDto, {
      depotId: DEPOT,
      lines: [],
      deliveryAddress: badAddress,
    });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'deliveryAddress')).toBe(true);
  });
});

/**
 * C12 · the quote request's shape, and the one thing it must NOT have.
 *
 * There is no phone field, deliberately: resolving a phone mints an account, so a quote
 * that accepted one would print a customer on every keystroke. The absence is the feature,
 * so it is asserted rather than left to be re-added by someone who finds it convenient.
 */
describe('CounterQuoteDto', () => {
  const valid = {
    depotId: '11111111-1111-4111-8111-111111111111',
    lines: [{ productId: '22222222-2222-4222-8222-222222222222', quantity: 2 }],
  };

  it('binds the nested lines rather than passing raw objects through', async () => {
    const dto = plainToInstance(CounterQuoteDto, valid);
    expect(dto.lines[0]).toBeInstanceOf(WalkInLineDto);
    expect(await validate(dto)).toEqual([]);
  });

  it('refuses an empty basket at the door', async () => {
    const dto = plainToInstance(CounterQuoteDto, { ...valid, lines: [] });
    expect(await validate(dto)).not.toEqual([]);
  });

  it('refuses a line the nested validator rejects', async () => {
    const dto = plainToInstance(CounterQuoteDto, {
      ...valid,
      lines: [{ productId: 'not-a-uuid', quantity: 0 }],
    });
    expect(await validate(dto)).not.toEqual([]);
  });

  /**
   * Run through the REAL pipe, not `plainToInstance`: it is `GlobalValidationPipe` that
   * decides what a route receives, and asserting the transform alone would have passed
   * while proving nothing.
   *
   * It turns out to be stronger than "the field is ignored": the pipe is
   * `forbidNonWhitelisted`, so a phone sent to the quote route is a 400. Pricing cannot be
   * made to resolve an identity even by a caller that tries.
   */
  it('REFUSES a phone somebody sends anyway — pricing cannot be made to create a customer', async () => {
    const pipe = new GlobalValidationPipe();

    await expect(
      pipe.transform(
        { ...valid, customerPhone: '081234567890' },
        { type: 'body', metatype: CounterQuoteDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts the declared shape through the same pipe', async () => {
    const pipe = new GlobalValidationPipe();
    const body = (await pipe.transform(
      { ...valid, customerId: '33333333-3333-4333-8333-333333333333' },
      { type: 'body', metatype: CounterQuoteDto },
    )) as unknown as Record<string, unknown>;

    expect(body.depotId).toBe(valid.depotId);
    expect(body.customerId).toBe('33333333-3333-4333-8333-333333333333');
  });
});

/**
 * C6: `isWalkIn` arrives as a query STRING, so its coercion is where a filter quietly
 * becomes the wrong filter. Absent must stay absent — that is what keeps every existing
 * list unchanged; `"false"` must mean false rather than "a non-empty string is truthy",
 * which is the classic way a boolean query param inverts itself.
 */
describe('ListOrdersQueryDto · from/to (flow 8c-1)', () => {
  const check = (raw: Record<string, unknown>) => validate(plainToInstance(ListOrdersQueryDto, raw));

  it('takes a day window', async () => {
    expect(await check({ from: '2026-11-19T17:00:00.000Z', to: '2026-11-20T17:00:00.000Z' })).toEqual([]);
    expect(await check({ from: '2026-11-19T17:00:00.000Z' })).toEqual([]);
  });

  it('refuses an upper bound before the lower one, and a non-date', async () => {
    const reversed = await check({ from: '2026-11-20T17:00:00.000Z', to: '2026-11-19T17:00:00.000Z' });
    expect(reversed.map((e) => e.property)).toEqual(['to']);
    const junk = await check({ from: 'kemarin' });
    expect(junk.map((e) => e.property)).toEqual(['from']);
  });
});

describe('ListOrdersQueryDto · isWalkIn', () => {
  const parse = (raw: Record<string, unknown>) =>
    plainToInstance(ListOrdersQueryDto, raw) as unknown as { isWalkIn?: boolean };

  it('stays absent when nobody asked', () => {
    expect(parse({}).isWalkIn).toBeUndefined();
  });

  it('reads "true" as counter sales only', () => {
    expect(parse({ isWalkIn: 'true' }).isWalkIn).toBe(true);
  });

  it('reads "false" as delivery orders only, not as truthy', () => {
    expect(parse({ isWalkIn: 'false' }).isWalkIn).toBe(false);
  });

  it('accepts a real boolean too, for callers that send JSON', () => {
    expect(parse({ isWalkIn: true }).isWalkIn).toBe(true);
  });
});

/**
 * K1.9. The move takes the whole snapshot, not an address-book id — the plan keeps its own
 * copy so that editing the address book cannot silently re-route a standing order or change
 * which depot prices it (D7). The nested validation is what stops a half-filled one landing.
 */
describe('ChangeSubscriptionAddressDto', () => {
  const dto = (deliveryAddress: unknown) =>
    plainToInstance(ChangeSubscriptionAddressDto, { deliveryAddress });

  it('accepts a complete address', async () => {
    const errors = await validate(
      dto({
        recipientName: 'Budi',
        phone: '081234567890',
        addressLine: 'Jl. Baru 1',
        city: 'Bandung',
        province: 'Jawa Barat',
      }),
    );
    expect(errors).toHaveLength(0);
  });

  it('refuses one missing its street line rather than moving a plan to nowhere', async () => {
    const errors = await validate(
      dto({
        recipientName: 'Budi',
        phone: '081234567890',
        city: 'Bandung',
        province: 'Jawa Barat',
      }),
    );
    expect(errors).toHaveLength(1);
  });

  it('refuses a payload with no address at all', async () => {
    expect(await validate(dto(undefined))).toHaveLength(1);
  });
});

// K1.9: @ValidateNested() alone says nothing about a nested object that isn't there — an
// absent body field passes validation and reaches the service as `undefined`, which is a 500
// for a request that was only ever the wrong shape. @IsDefined() is what makes it a 400.
describe('required nested objects reject an absent body field', () => {
  const id = '00000000-0000-4000-8000-000000000001';

  const errorsFor = async (cls: new () => object, body: Record<string, unknown>) =>
    (await validate(plainToInstance(cls, body))).map((e) => e.property);

  it('CreateSubscriptionDto rejects a body with no deliveryAddress', async () => {
    expect(
      await errorsFor(CreateSubscriptionDto, {
        productId: id,
        quantity: 1,
        frequency: 'WEEKLY',
        firstDeliveryAt: '2026-09-01T00:00:00.000Z',
      }),
    ).toContain('deliveryAddress');
  });

  it('CheckoutDto rejects a body with no deliveryAddress', async () => {
    expect(await errorsFor(CheckoutDto, {})).toContain('deliveryAddress');
  });
});

describe('TaxPreviewQueryDto (FR-034)', () => {
  it('reads the query-string number and accepts a normal total', async () => {
    const dto = plainToInstance(TaxPreviewQueryDto, { total: '25000' });
    expect(dto.total).toBe(25000);
    expect(await validate(dto)).toEqual([]);
  });

  it.each([['-1'], ['abc'], ['2000000000'], ['10.123']])('rejects %p', async (total) => {
    const dto = plainToInstance(TaxPreviewQueryDto, { total });
    expect((await validate(dto)).length).toBeGreaterThan(0);
  });
});

describe('RescheduleOrderDto (FR-052)', () => {
  it('needs an ISO-8601 instant', async () => {
    expect(
      await validate(
        plainToInstance(RescheduleOrderDto, { scheduledFor: '2026-09-01T04:00:00.000Z' }),
      ),
    ).toEqual([]);
    expect(
      (await validate(plainToInstance(RescheduleOrderDto, { scheduledFor: 'besok' }))).length,
    ).toBe(1);
    expect((await validate(plainToInstance(RescheduleOrderDto, {}))).length).toBe(1);
  });
});

describe('CheckoutDto scheduledFor (FR-036)', () => {
  const base = {
    deliveryAddress: { recipientName: 'A', phone: '+62811', addressLine: 'Jl 1', city: 'Jakarta' },
  };
  it('is optional, and when sent must be ISO-8601', async () => {
    expect(await validate(plainToInstance(CheckoutDto, base))).toEqual([]);
    expect(
      await validate(
        plainToInstance(CheckoutDto, { ...base, scheduledFor: '2026-09-01T02:00:00.000Z' }),
      ),
    ).toEqual([]);
    expect(
      (await validate(plainToInstance(CheckoutDto, { ...base, scheduledFor: 'besok pagi' })))
        .length,
    ).toBeGreaterThan(0);
  });
});

describe('SubscriptionReroutePreviewDto (P3-3)', () => {
  const id = '6f1c2b3a-1d2e-4f5a-8b9c-0d1e2f3a4b5c';
  const errorsOf = async (body: object) =>
    (await validate(plainToInstance(SubscriptionReroutePreviewDto, body))).map((e) => e.property);

  it('takes a suspension or a moved / resized depot', async () => {
    expect(await errorsOf({ depotId: id, active: false })).toEqual([]);
    expect(await errorsOf({ depotId: id, lat: -6.9, lng: 107.6, serviceRadiusKm: 5 })).toEqual([]);
  });

  it('takes a reopening (its location is checked by the handler), and refuses junk', async () => {
    expect(await errorsOf({ depotId: id, active: true })).toEqual([]);
    expect(await errorsOf({ depotId: id, active: 'yes' })).toEqual(['active']);
    expect(await errorsOf({ depotId: id, lat: 91 })).toEqual(['lat']);
    expect(await errorsOf({ depotId: id, serviceRadiusKm: -1 })).toEqual(['serviceRadiusKm']);
    expect(await errorsOf({ depotId: 'nope' })).toEqual(['depotId']);
  });
});

// "Ambil sendiri": the address stops being required when `pickup` is sent, and nothing else is
// loosened. Both-and-neither is the SERVICE's call (CheckoutModeError); the DTO only has to let
// a pick-up through and still refuse a body that names neither.
describe('CheckoutDto pickup', () => {
  const depotId = '6f1c2b3a-1d2e-4f5a-8b9c-0d1e2f3a4b5c';
  const pickup = { depotId, recipientName: 'Budi', phone: '081234567890' };
  const delivery = { recipientName: 'A', phone: '+62811', addressLine: 'Jl 1', city: 'Jakarta' };
  const errorsFor = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(CheckoutDto, body))).map((e) => e.property);

  it('takes a pick-up with no delivery address', async () => {
    expect(await errorsFor({ pickup })).toEqual([]);
  });

  it('still takes a delivery with no pick-up', async () => {
    expect(await errorsFor({ deliveryAddress: delivery })).toEqual([]);
  });

  it('refuses a body that names neither, on the address as before', async () => {
    expect(await errorsFor({})).toContain('deliveryAddress');
  });

  it('leaves a body with both to the service, which refuses it as one checkout of two kinds', async () => {
    expect(await errorsFor({ pickup, deliveryAddress: delivery })).toEqual([]);
  });

  it.each([
    ['a depot id that is not a uuid', { ...pickup, depotId: 'depot-1' }],
    ['no collector name', { ...pickup, recipientName: '' }],
    ['no collector phone', { ...pickup, phone: '' }],
    ['a collector name over 120 characters', { ...pickup, recipientName: 'x'.repeat(121) }],
    ['a phone over 20 characters', { ...pickup, phone: '1'.repeat(21) }],
  ])('refuses %s', async (_label, bad) => {
    expect(await errorsFor({ pickup: bad })).toContain('pickup');
  });
});

describe('PickupHandoverDto', () => {
  const check = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(PickupHandoverDto, body))).map((e) => e.property);

  it('takes no body, a whole count, and 0 (an answer, not a blank)', async () => {
    expect(await check({})).toEqual([]);
    expect(await check({ emptiesReturned: 3 })).toEqual([]);
    expect(await check({ emptiesReturned: 0 })).toEqual([]);
  });

  it.each([[-1], [1.5], [1001], ['2']])('refuses an empties count of %p', async (value) => {
    expect(await check({ emptiesReturned: value })).toContain('emptiesReturned');
  });
});
