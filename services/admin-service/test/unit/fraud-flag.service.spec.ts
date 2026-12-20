import { randomUUID } from 'node:crypto';

import { FraudEntityType, FraudLevel, FraudStatus } from '../../src/domain/fraud';
import { FraudFlagAlreadyOpenError, FraudFlagNotFoundError } from '../../src/domain/errors';
import { FraudFlagService } from '../../src/application/services/fraud-flag.service';
import {
  FakeAccountSuspension,
  InMemoryFraudFlagRepository,
  makeFraudFlag,
} from '../support/fakes';

describe('FraudFlagService', () => {
  let repo: InMemoryFraudFlagRepository;
  let service: FraudFlagService;

  let accounts: FakeAccountSuspension;

  beforeEach(() => {
    repo = new InMemoryFraudFlagRepository();
    accounts = new FakeAccountSuspension();
    service = new FraudFlagService(repo, accounts);
  });

  // The review queue printed an ACCOUNT flag as the customer's 36-character account id.
  describe('withLabels', () => {
    it('names an ACCOUNT flag, keeps a readable order reference, and drops a bare id', async () => {
      const budi = randomUUID();
      const stranger = randomUUID();
      const asked: string[][] = [];
      const named = new FraudFlagService(repo, accounts, async (ids) => {
        asked.push(ids);
        return new Map([[budi, 'Budi Fiktif']]);
      });

      const [byName, unknown, orderNumber, orderId] = await named.withLabels([
        makeFraudFlag({ entityType: FraudEntityType.ACCOUNT, entityRef: budi }),
        makeFraudFlag({ entityType: FraudEntityType.ACCOUNT, entityRef: stranger }),
        makeFraudFlag({ entityType: FraudEntityType.ORDER, entityRef: 'HM-260909-001' }),
        makeFraudFlag({ entityType: FraudEntityType.ORDER, entityRef: randomUUID() }),
      ]);

      expect(byName.entityLabel).toBe('Budi Fiktif');
      // auth-service did not know this account: null, so the screen says so in words.
      expect(unknown.entityLabel).toBeNull();
      expect(orderNumber.entityLabel).toBe('HM-260909-001');
      expect(orderId.entityLabel).toBeNull();
      // Only the account flags go to auth-service; an order reference is not an account id.
      expect(asked).toEqual([[budi, stranger]]);
      // The flag itself comes back untouched.
      expect(byName.entityRef).toBe(budi);
    });

    it('labels nothing about accounts when no resolver is wired', async () => {
      const [flag] = await service.withLabels([
        makeFraudFlag({ entityType: FraudEntityType.ACCOUNT, entityRef: randomUUID() }),
      ]);
      expect(flag.entityLabel).toBeNull();
    });
  });

  it('ingests a flag with the supplied score/level/signals', async () => {
    const rec = await service.ingest({
      entityType: FraudEntityType.ORDER,
      entityRef: 'ORD-1',
      score: 91,
      level: FraudLevel.HIGH,
      signals: ['New address'],
    });
    expect(rec.score).toBe(91);
    expect(rec.status).toBe(FraudStatus.OPEN);
  });

  it('lists highest-score first and filters by level/status', async () => {
    repo.rows = [
      makeFraudFlag({
        entityRef: 'low',
        score: 40,
        level: FraudLevel.LOW,
        status: FraudStatus.OPEN,
      }),
      makeFraudFlag({
        entityRef: 'high',
        score: 90,
        level: FraudLevel.HIGH,
        status: FraudStatus.REVIEWED,
      }),
      makeFraudFlag({
        entityRef: 'mid',
        score: 65,
        level: FraudLevel.MEDIUM,
        status: FraudStatus.OPEN,
      }),
    ];
    const all = await service.list({});
    expect(all.map((f) => f.entityRef)).toEqual(['high', 'mid', 'low']); // highest score first
    expect(await service.list({ level: FraudLevel.HIGH })).toHaveLength(1);
    expect(await service.list({ status: FraudStatus.OPEN })).toHaveLength(2);
  });

  it('review/block/clear transition the status', async () => {
    const f = makeFraudFlag();
    repo.rows = [f];
    expect((await service.review(f.id)).status).toBe(FraudStatus.REVIEWED);
    expect((await service.block(f.id)).status).toBe(FraudStatus.BLOCKED);
    expect((await service.clear(f.id)).status).toBe(FraudStatus.CLEARED);
  });

  it('persists the trimmed decision reason, and nulls a blank one', async () => {
    const f = makeFraudFlag();
    repo.rows = [f];
    expect((await service.review(f.id, '  pelanggan lama  ')).decisionReason).toBe('pelanggan lama');
    expect((await service.clear(f.id, '   ')).decisionReason).toBeNull();
    expect((await service.block(f.id, 'mencurigakan')).decisionReason).toBe('mencurigakan');
  });

  it('throws FraudFlagNotFoundError for unknown ids', async () => {
    await expect(service.review('nope')).rejects.toBeInstanceOf(FraudFlagNotFoundError);
    await expect(service.block('nope')).rejects.toBeInstanceOf(FraudFlagNotFoundError);
    await expect(service.clear('nope')).rejects.toBeInstanceOf(FraudFlagNotFoundError);
  });
});

/*
 * CA-2-05: "Blokir" in the fraud queue blocked nothing.
 *
 * It set the FLAG's own status and stopped there — the operator pressed it, the row turned
 * red, and the customer kept ordering. auth-service already refuses a SUSPENDED account at
 * sign-in; nothing ever asked it to.
 */
describe('FraudFlagService blocking the account (CA-2-05)', () => {
  const accountFlag = {
    entityType: FraudEntityType.ACCOUNT,
    entityRef: 'cust-1',
    score: 90,
    level: FraudLevel.HIGH,
    signals: ['many orders, one card'],
  };

  it('suspends the account behind an ACCOUNT flag', async () => {
    const repo = new InMemoryFraudFlagRepository();
    const accounts = new FakeAccountSuspension();
    const service = new FraudFlagService(repo, accounts);
    const flag = await service.ingest(accountFlag);

    const blocked = await service.block(flag.id);

    expect(blocked.status).toBe(FraudStatus.BLOCKED);
    expect(accounts.calls).toEqual([{ customerId: 'cust-1', active: false }]);
  });

  /*
   * The heart of it. A flag that reads BLOCKED while the account still signs in is the
   * exact state being fixed, so an unreachable auth-service must leave the flag OPEN and
   * the operator must see an error — not a false confirmation.
   */
  it('leaves the flag OPEN when the account could not be suspended', async () => {
    const repo = new InMemoryFraudFlagRepository();
    const accounts = new FakeAccountSuspension();
    const service = new FraudFlagService(repo, accounts);
    const flag = await service.ingest(accountFlag);
    accounts.fail = true;

    await expect(service.block(flag.id)).rejects.toThrow(/unreachable/);

    expect((await repo.findById(flag.id))!.status).toBe(FraudStatus.OPEN);
  });

  // AAS-03: a second clear re-ran the reinstate (blockedAt stays set), which could reopen an account
  // that had been suspended again through another path since. Clearing a CLEARED flag is a no-op.
  it('a second clear changes nothing and does not touch the account again', async () => {
    const repo = new InMemoryFraudFlagRepository();
    const accounts = new FakeAccountSuspension();
    const service = new FraudFlagService(repo, accounts);
    const flag = await service.ingest(accountFlag);
    await service.block(flag.id);
    await service.clear(flag.id, 'false alarm');
    accounts.calls.length = 0;

    const again = await service.clear(flag.id, 'changed my mind');

    expect(accounts.calls).toEqual([]);
    expect(again.status).toBe(FraudStatus.CLEARED);
    expect(again.decisionReason).toBe('false alarm');
  });

  it('lifts the suspension when the flag is cleared', async () => {
    const repo = new InMemoryFraudFlagRepository();
    const accounts = new FakeAccountSuspension();
    const service = new FraudFlagService(repo, accounts);
    const flag = await service.ingest(accountFlag);
    await service.block(flag.id);

    await service.clear(flag.id);

    expect(accounts.calls).toEqual([
      { customerId: 'cust-1', active: false },
      { customerId: 'cust-1', active: true },
    ]);
  });

  /*
   * ADM-8, the first failure mode: an account held by TWO suspicions was released by
   * resolving either one. The other flag stayed BLOCKED on the screen while the customer
   * ordered again.
   */
  it('refuses a second OPEN flag for the same entity', async () => {
    const service = new FraudFlagService(new InMemoryFraudFlagRepository(), new FakeAccountSuspension());
    await service.ingest(accountFlag);
    await expect(service.ingest(accountFlag)).rejects.toBeInstanceOf(FraudFlagAlreadyOpenError);
  });

  it('puts the flag back when reinstating the account fails after the clear', async () => {
    const repo = new InMemoryFraudFlagRepository();
    const accounts = new FakeAccountSuspension();
    const service = new FraudFlagService(repo, accounts);
    const flag = await service.ingest(accountFlag);
    await service.block(flag.id);
    jest.spyOn(accounts, 'setActive').mockRejectedValueOnce(new Error('auth down'));
    await expect(service.clear(flag.id)).rejects.toThrow('auth down');
    expect((await repo.findById(flag.id))?.status).toBe(FraudStatus.BLOCKED);
  });

  it('leaves the account suspended while another flag still holds it', async () => {
    const repo = new InMemoryFraudFlagRepository();
    const accounts = new FakeAccountSuspension();
    const service = new FraudFlagService(repo, accounts);
    const first = await service.ingest(accountFlag);
    // Only one flag per account can be OPEN, so the first is decided before the second is raised.
    await service.block(first.id);
    const second = await service.ingest(accountFlag);
    await service.block(second.id);
    accounts.calls.length = 0;

    await service.clear(first.id);
    expect(accounts.calls).toEqual([]);

    // Once the last hold is resolved, the account comes back.
    await service.clear(second.id);
    expect(accounts.calls).toEqual([{ customerId: accountFlag.entityRef, active: true }]);
  });

  /*
   * ADM-8, the second: the ORDINARY path. Block, mark reviewed, clear — the old rule read
   * the flag's CURRENT status, which by then said REVIEWED, so the suspension was never
   * lifted. The account stayed locked out with every flag against it resolved.
   */
  it('reinstates after the block → review → clear path', async () => {
    const repo = new InMemoryFraudFlagRepository();
    const accounts = new FakeAccountSuspension();
    const service = new FraudFlagService(repo, accounts);
    const flag = await service.ingest(accountFlag);

    await service.block(flag.id);
    await service.review(flag.id);
    accounts.calls.length = 0;
    await service.clear(flag.id);

    expect(accounts.calls).toEqual([{ customerId: accountFlag.entityRef, active: true }]);
  });

  it('does not reinstate an account a flag never blocked', async () => {
    const repo = new InMemoryFraudFlagRepository();
    const accounts = new FakeAccountSuspension();
    const service = new FraudFlagService(repo, accounts);
    const flag = await service.ingest(accountFlag);

    // Reviewed, then cleared: nothing was ever suspended, so nothing is lifted — and an
    // account suspended for some OTHER reason must not be reopened by tidying this queue.
    await service.review(flag.id);
    await service.clear(flag.id);

    expect(accounts.calls).toEqual([]);
  });

  /*
   * An ORDER flag has no account to suspend — `entityRef` is an order id. Blocking one is
   * still a real decision the queue records; it just cannot reach into order-service from
   * here, and that is not pretended at.
   */
  it('records an ORDER flag without touching any account', async () => {
    const repo = new InMemoryFraudFlagRepository();
    const accounts = new FakeAccountSuspension();
    const service = new FraudFlagService(repo, accounts);
    const flag = await service.ingest({
      ...accountFlag,
      entityType: FraudEntityType.ORDER,
      entityRef: 'order-9',
    });

    const blocked = await service.block(flag.id);

    expect(blocked.status).toBe(FraudStatus.BLOCKED);
    expect(accounts.calls).toEqual([]);
  });
});
