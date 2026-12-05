import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { InternalAuthGuard, IS_PUBLIC_KEY } from '@hydromart/platform';

import { AppGallonBuyersRepository } from '../../src/application/ports/app-gallon-buyers.repository';
import { AppGallonBuyersController } from '../../src/modules/app-gallon-buyers.controller';
import { AppGallonBuyersDto } from '../../src/modules/dto/app-gallon-buyers.dto';

const DEPOT = '11111111-1111-4111-8111-111111111111';
const SINCE = '2026-12-04T17:00:00.000Z';
const UNTIL = '2026-12-20T00:00:00.000Z';

const dto = (over: Record<string, unknown> = {}) =>
  plainToInstance(AppGallonBuyersDto, { since: SINCE, until: UNTIL, minGallons: '5', ...over });
const errors = async (over: Record<string, unknown> = {}) => (await validate(dto(over))).length;

describe('AppGallonBuyersController (galon ke-6)', () => {
  const repo = (): jest.Mocked<AppGallonBuyersRepository> => ({
    find: jest.fn().mockResolvedValue({ customerIds: ['c1'], truncated: false }),
  });

  it('turns the query strings into instants and a number, and returns the repository answer as is', async () => {
    const r = repo();
    const out = await new AppGallonBuyersController(r).find(dto({ depotId: DEPOT }));
    expect(out).toEqual({ customerIds: ['c1'], truncated: false });
    expect(r.find).toHaveBeenCalledWith({
      since: new Date(SINCE),
      until: new Date(UNTIL),
      depotId: DEPOT,
      minGallons: 5,
    });
  });

  it('asks every depot when none is named', async () => {
    const r = repo();
    await new AppGallonBuyersController(r).find(dto());
    expect(r.find).toHaveBeenCalledWith(expect.objectContaining({ depotId: null }));
  });

  it('is internal-key only: public to the JWT guard, guarded by InternalAuthGuard', () => {
    const handler = AppGallonBuyersController.prototype.find;
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata('__guards__', handler)).toContain(InternalAuthGuard);
  });

  it('validates the window and the threshold', async () => {
    expect(await errors()).toBe(0);
    expect(await errors({ depotId: DEPOT })).toBe(0);
    expect(await errors({ since: undefined })).toBeGreaterThan(0);
    expect(await errors({ since: '2026-02-30T00:00:00Z' })).toBeGreaterThan(0);
    expect(await errors({ until: '2026-12-01T00:00:00Z' })).toBeGreaterThan(0);
    expect(await errors({ depotId: 'not-a-uuid' })).toBeGreaterThan(0);
    expect(await errors({ depotId: '' })).toBeGreaterThan(0);
    expect(await errors({ minGallons: '0' })).toBeGreaterThan(0);
    expect(await errors({ minGallons: '1001' })).toBeGreaterThan(0);
    expect(await errors({ minGallons: '2.5' })).toBeGreaterThan(0);
    expect(await errors({ minGallons: undefined })).toBeGreaterThan(0);
  });

  it('accepts the inclusive boundaries', async () => {
    expect(await errors({ minGallons: '1' })).toBe(0);
    expect(await errors({ minGallons: '1000' })).toBe(0);
    expect(await errors({ until: SINCE })).toBe(0);
  });

  it('fails closed on an instant without an explicit zone', async () => {
    for (const bad of ['2026-12-05', '2026-12-05T00:00:00']) {
      expect(await errors({ since: bad })).toBeGreaterThan(0);
      expect(await errors({ until: bad })).toBeGreaterThan(0);
    }
    for (const ok of [SINCE, '2026-12-05T00:00:00+07:00']) {
      expect(await errors({ since: ok, until: '2026-12-31T00:00:00Z' })).toBe(0);
    }
    expect(await errors({ until: '2026-12-20T00:00:00+07:00' })).toBe(0);
  });
});
