import { auditBeforeStorage, parkAuditBefore, parkAuditBeforeOf, parkAuditBeforeRow } from './audit-before';

/*
 * What a handler says it is about to replace, handed to the recorder without threading the request through.
 * Every helper is a no-op outside a request (a job, a test), and never throws.
 */
const inRequest = (fn: () => void): Record<string, unknown> | undefined => {
  const store: { before?: Record<string, unknown> } = {};
  auditBeforeStorage.run(store, fn);
  return store.before;
};

describe('parkAuditBefore', () => {
  it('keeps what a handler names, and merges a second call into the first', () => {
    const before = inRequest(() => {
      parkAuditBefore({ price: 18000 });
      parkAuditBefore({ name: 'Galon' });
    });
    expect(before).toEqual({ price: 18000, name: 'Galon' });
  });

  it('ignores anything that is not a plain object, and does nothing outside a request', () => {
    expect(
      inRequest(() => {
        parkAuditBefore(null);
        parkAuditBefore('x');
        parkAuditBefore([1, 2]);
        parkAuditBefore(undefined);
      }),
    ).toBeUndefined();
    expect(() => parkAuditBefore({ price: 1 })).not.toThrow();
    expect(() => parkAuditBeforeOf({ a: 1 }, { a: 2 })).not.toThrow();
    expect(() => parkAuditBeforeRow({ a: 1 })).not.toThrow();
  });
});

describe('parkAuditBeforeOf', () => {
  it('keeps, for each field the patch sets, what the row holds now (null when it holds nothing)', () => {
    const before = inRequest(() =>
      parkAuditBeforeOf(
        { price: 18000, label: 'Galon', unit: 'pcs' },
        { price: 20000, minimumStock: 5, unit: undefined },
      ),
    );
    // `unit` is not in the patch (undefined), `minimumStock` the row never had.
    expect(before).toEqual({ price: 18000, minimumStock: null });
  });

  it('keeps a date as ISO text, so a voucher\'s old validity survives the depth-one trail', () => {
    const before = inRequest(() =>
      parkAuditBeforeOf({ validUntil: new Date('2026-12-31T00:00:00.000Z') }, { validUntil: new Date('2027-01-31T00:00:00.000Z') }),
    );
    expect(before).toEqual({ validUntil: '2026-12-31T00:00:00.000Z' });
  });
});

describe('parkAuditBeforeRow', () => {
  it('keeps the plain fields of a row about to be removed, dates as ISO text, and drops what is not plain', () => {
    const before = inRequest(() =>
      parkAuditBeforeRow({
        id: 't-1',
        minQty: 5,
        active: true,
        note: null,
        validTo: new Date('2026-12-31T00:00:00.000Z'),
        nested: { a: 1 },
        list: [1, 2],
        run: () => 1,
        missing: undefined,
      }),
    );
    expect(before).toEqual({
      id: 't-1',
      minQty: 5,
      active: true,
      note: null,
      validTo: '2026-12-31T00:00:00.000Z',
    });
  });
});
