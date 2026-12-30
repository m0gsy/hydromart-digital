import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { ResellersAmongDto } from '../../src/modules/dto/pdp.dto';

const ID = '11111111-1111-4111-8111-111111111111';
const errorsOf = async (body: unknown): Promise<number> =>
  (await validate(plainToInstance(ResellersAmongDto, body))).length;

// One depot-day's buyers: a list of ids, never empty, never unbounded.
describe('ResellersAmongDto', () => {
  it('accepts a list of customer ids', async () => {
    expect(await errorsOf({ customerIds: [ID] })).toBe(0);
  });

  it('refuses an empty list, a non-id, a non-list and more than 2,000 ids', async () => {
    expect(await errorsOf({ customerIds: [] })).toBeGreaterThan(0);
    expect(await errorsOf({ customerIds: ['bukan-id'] })).toBeGreaterThan(0);
    expect(await errorsOf({ customerIds: ID })).toBeGreaterThan(0);
    expect(await errorsOf({ customerIds: Array.from({ length: 2001 }, () => ID) })).toBeGreaterThan(0);
    expect(await errorsOf({ customerIds: Array.from({ length: 2000 }, () => ID) })).toBe(0);
  });
});
