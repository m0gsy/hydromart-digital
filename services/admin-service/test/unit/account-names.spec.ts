import { randomUUID } from 'node:crypto';

import { accountNamesOf } from '../../src/application/account-names';

describe('accountNamesOf', () => {
  it('asks auth-service only about real account ids, and returns what it knows', async () => {
    const budi = randomUUID();
    const asked: string[][] = [];
    const resolver = async (ids: string[]) => {
      asked.push(ids);
      return new Map([[budi, 'Budi Fiktif']]);
    };

    const names = await accountNamesOf(resolver, [budi, null, undefined, 'order-service', '', 'staff-9']);

    // One non-UUID would make auth-service refuse the whole batch, so none is sent.
    expect(asked).toEqual([[budi]]);
    expect(names.get(budi)).toBe('Budi Fiktif');
  });

  it('is an empty map when no resolver is wired', async () => {
    expect((await accountNamesOf(undefined, [randomUUID()])).size).toBe(0);
  });

  it('is an empty map when auth-service knows none of them', async () => {
    const names = await accountNamesOf(async () => new Map(), [randomUUID()]);
    expect(names.size).toBe(0);
  });
});
