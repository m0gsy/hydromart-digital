import { randomUUID } from 'node:crypto';

import {
  InvalidVoucherValueError,
  VoucherAppOnlyError,
  VoucherNeedsAppUpdateError,
} from '../../src/domain/errors';
import { DiscountType } from '../../src/domain/voucher';
import {
  AppGallonBuyersPort,
  AppGallonBuyersQuery,
  AppGallonBuyersResult,
} from '../../src/application/ports/app-gallon-buyers.port';
import { CreateVoucherData } from '../../src/application/ports/voucher.repository';
import { VoucherService } from '../../src/application/services/voucher.service';
import { FakeCustomerLookup, FakeNotification, InMemoryVoucherRepository } from '../support/fakes';

const GALON = '0a1b2c3d-1111-4222-8333-444455556666';
const DEPOT = '9f8e7d6c-1111-4222-8333-444455556666';
const START = new Date('2026-01-01T00:00:00.000Z');
const LINES = [{ productId: GALON, categoryId: null, lineTotal: 16000, quantity: 2, unitPrice: 8000 }];

const freeUnit = (o: Partial<CreateVoucherData> = {}): CreateVoucherData => ({
  code: 'GALON6JTW',
  description: 'Gratis 1 galon — hadiah 5 galon pesan lewat aplikasi',
  discountType: DiscountType.FREE_UNIT,
  value: 1,
  minSpend: 0,
  maxDiscount: null,
  validFrom: START,
  validUntil: null,
  usageLimit: null,
  perCustomerLimit: 1,
  audience: 'GRANTED',
  productId: GALON,
  depotId: DEPOT,
  appOnly: true,
  grantAfterAppGallons: 5,
  ...o,
});

class FakeBuyers implements AppGallonBuyersPort {
  calls: AppGallonBuyersQuery[] = [];
  ids: string[] = [];
  truncated = false;
  error: Error | null = null;
  /** 0-based indexes of the calls that throw (for the several-vouchers cases). */
  failOn = new Set<number>();
  async find(q: AppGallonBuyersQuery): Promise<AppGallonBuyersResult> {
    const n = this.calls.length;
    this.calls.push(q);
    if (this.error) throw this.error;
    if (this.failOn.has(n)) throw new Error(`buyers call ${n} failed`);
    return { customerIds: this.ids, truncated: this.truncated };
  }
}

describe('VoucherService · FREE_UNIT, app-only and the milestone sweep', () => {
  let repo: InMemoryVoucherRepository;
  let notifications: FakeNotification;
  let buyers: FakeBuyers;
  let service: VoucherService;

  beforeEach(() => {
    repo = new InMemoryVoucherRepository();
    notifications = new FakeNotification();
    buyers = new FakeBuyers();
    service = new VoucherService(repo, new FakeCustomerLookup(), notifications, undefined, buyers);
  });

  describe('rules at create and update', () => {
    it('refuses FREE_UNIT with neither a product nor a category', async () => {
      await expect(service.create(freeUnit({ productId: null }))).rejects.toBeInstanceOf(InvalidVoucherValueError);
    });

    it('refuses a maxDiscount and more than 99 free units', async () => {
      await expect(service.create(freeUnit({ maxDiscount: 5000 }))).rejects.toThrow(/maks diskon/);
      await expect(service.create(freeUnit({ value: 100 }))).rejects.toThrow(/1 sampai 99/);
    });

    it('judges a patch against the voucher it already is', async () => {
      const v = await service.create(
        freeUnit({
          code: 'PERSEN20',
          discountType: DiscountType.PERCENTAGE,
          value: 20,
          maxDiscount: 20000,
          audience: 'PUBLIC',
          appOnly: false,
          grantAfterAppGallons: null,
        }),
      );
      const seen = v.updatedAt.toISOString();
      await expect(service.update(v.id, { discountType: DiscountType.FREE_UNIT, value: 1 }, seen)).rejects.toThrow(
        /maks diskon/,
      );
      await expect(
        service.update(v.id, { discountType: DiscountType.FREE_UNIT, value: 1, maxDiscount: null }, seen),
      ).resolves.toMatchObject({ discountType: DiscountType.FREE_UNIT });
    });

    it('requires GRANTED and a start date for an auto-grant threshold, on create and on update', async () => {
      await expect(service.create(freeUnit({ audience: 'PUBLIC' }))).rejects.toThrow(/khusus pelanggan/);
      await expect(service.create(freeUnit({ validFrom: null }))).rejects.toThrow(/tanggal mulai/);
      const v = await service.create(freeUnit());
      const seen = v.updatedAt.toISOString();
      await expect(service.update(v.id, { audience: 'PUBLIC' }, seen)).rejects.toThrow(/khusus pelanggan/);
      await expect(
        service.update(v.id, { grantAfterAppGallons: null, audience: 'PUBLIC' }, seen),
      ).resolves.toBeDefined();
    });
  });

  describe('rules at create and update, edges', () => {
    describe('a milestone voucher is spendable once per customer (D1)', () => {
      it('refuses a limit of 2 on create, accepts 1 and an omitted limit', async () => {
        await expect(service.create(freeUnit({ perCustomerLimit: 2 }))).rejects.toThrow(/hanya boleh dipakai 1 kali/);
        await expect(service.create(freeUnit({ code: 'ONCE0001', perCustomerLimit: 1 }))).resolves.toBeDefined();
        const noLimit: Partial<CreateVoucherData> = freeUnit({ code: 'ONCE0002' });
        delete noLimit.perCustomerLimit;
        await expect(service.create(noLimit as CreateVoucherData)).resolves.toBeDefined();
      });

      it('refuses patching the limit to 2, and refuses a stored limit of 3 once a threshold is set', async () => {
        const v = await service.create(freeUnit({ code: 'ONCE0003' }));
        await expect(service.update(v.id, { perCustomerLimit: 2 }, v.updatedAt.toISOString())).rejects.toThrow(
          /hanya boleh dipakai 1 kali/,
        );
        const plain = await service.create(freeUnit({ code: 'ONCE0004', grantAfterAppGallons: null, perCustomerLimit: 3 }));
        await expect(
          service.update(plain.id, { grantAfterAppGallons: 5 }, plain.updatedAt.toISOString()),
        ).rejects.toThrow(/hanya boleh dipakai 1 kali/);
      });

      it('lets an unrelated patch on a valid milestone voucher through, and a plain voucher keep limit 5', async () => {
        const v = await service.create(freeUnit({ code: 'ONCE0005' }));
        await expect(
          service.update(v.id, { description: 'baru' }, v.updatedAt.toISOString()),
        ).resolves.toBeDefined();
        await expect(
          service.create(freeUnit({ code: 'ONCE0006', grantAfterAppGallons: null, perCustomerLimit: 5 })),
        ).resolves.toBeDefined();
      });
    });

    it.each([0, -1, 1.5, 1001])('refuses an auto-grant threshold of %p on create and update', async (n) => {
      await expect(service.create(freeUnit({ grantAfterAppGallons: n }))).rejects.toThrow(/bilangan bulat 1 sampai 1000/);
      const v = await service.create(freeUnit({ code: 'EDGE0001' }));
      await expect(service.update(v.id, { grantAfterAppGallons: n }, v.updatedAt.toISOString())).rejects.toThrow(
        /bilangan bulat 1 sampai 1000/,
      );
    });

    it('accepts the edges: threshold 1000 and 99 free units', async () => {
      await expect(service.create(freeUnit({ code: 'EDGE1000', grantAfterAppGallons: 1000 }))).resolves.toBeDefined();
      await expect(service.create(freeUnit({ code: 'EDGE0099', value: 99 }))).resolves.toBeDefined();
    });

    it('refuses a fractional free-unit count on create and update', async () => {
      await expect(service.create(freeUnit({ value: 1.5 }))).rejects.toThrow(/1 sampai 99/);
      const v = await service.create(freeUnit({ code: 'EDGE0002' }));
      await expect(service.update(v.id, { value: 1.5 }, v.updatedAt.toISOString())).rejects.toThrow(/1 sampai 99/);
    });

    it('judges update against the stored voucher: no start date, no scope, value 100', async () => {
      const v = await service.create(freeUnit({ code: 'EDGE0003' }));
      const seen = v.updatedAt.toISOString();
      await expect(service.update(v.id, { validFrom: null }, seen)).rejects.toThrow(/tanggal mulai/);
      await expect(service.update(v.id, { productId: null }, seen)).rejects.toThrow(/satu produk atau kategori/);
      await expect(service.update(v.id, { value: 100 }, seen)).rejects.toThrow(/1 sampai 99/);
    });
  });

  describe('quote and redeem', () => {
    let id: string;
    beforeEach(async () => {
      id = (await service.create(freeUnit())).id;
      await service.grant(id, 'cust-1');
    });

    it('quotes one free gallon at the line price', async () => {
      await expect(service.quote('GALON6JTW', 'cust-1', 16000, 5000, DEPOT, LINES)).resolves.toMatchObject({
        discount: 8000,
        discountType: DiscountType.FREE_UNIT,
      });
    });

    it('fails closed when the lines carry no quantity or unit price (a pre-PR-2 caller)', async () => {
      await expect(
        service.quote('GALON6JTW', 'cust-1', 16000, 0, DEPOT, [
          { productId: GALON, categoryId: null, lineTotal: 16000 },
        ]),
      ).rejects.toBeInstanceOf(VoucherNeedsAppUpdateError);
    });

    it('refuses the till on quote, and allows the app and an absent channel', async () => {
      await expect(service.quote('GALON6JTW', 'cust-1', 16000, 0, DEPOT, LINES, 'COUNTER')).rejects.toBeInstanceOf(
        VoucherAppOnlyError,
      );
      await expect(service.quote('GALON6JTW', 'cust-1', 16000, 0, DEPOT, LINES, 'APP')).resolves.toBeDefined();
      await expect(service.quote('GALON6JTW', 'cust-1', 16000, 0, DEPOT, LINES)).resolves.toBeDefined();
    });

    it('lets the till quote a voucher that is not app-only', async () => {
      const open = await service.create(freeUnit({ code: 'GALON9JTW', appOnly: false }));
      await service.grant(open.id, 'cust-1');
      await expect(service.quote('GALON9JTW', 'cust-1', 16000, 0, DEPOT, LINES, 'COUNTER')).resolves.toBeDefined();
    });

    it('refuses channel COUNTER on redeem and burns nothing', async () => {
      await expect(
        service.redeem('GALON6JTW', 'cust-1', randomUUID(), 16000, 0, DEPOT, LINES, 'COUNTER'),
      ).rejects.toBeInstanceOf(VoucherAppOnlyError);
      expect(repo.vouchers[0]!.usedCount).toBe(0);
      expect(repo.redemptions).toHaveLength(0);
    });

    it('redeems for the app, and for a legacy caller that sends no channel', async () => {
      await expect(
        service.redeem('GALON6JTW', 'cust-1', randomUUID(), 16000, 0, DEPOT, LINES, 'APP'),
      ).resolves.toMatchObject({ discountApplied: 8000 });
      await service.grant((await service.create(freeUnit({ code: 'GALON7JTW' }))).id, 'cust-1');
      await expect(
        service.redeem('GALON7JTW', 'cust-1', randomUUID(), 16000, 0, DEPOT, LINES),
      ).resolves.toMatchObject({ discountApplied: 8000 });
    });

    it('leaves an app-only voucher out of the till list, and keeps one that is not app-only', async () => {
      expect(await service.grantedForCounter('cust-1', DEPOT)).toEqual([]);
      const open = await service.create(freeUnit({ code: 'GALON8JTW', appOnly: false }));
      await service.grant(open.id, 'cust-1');
      expect((await service.grantedForCounter('cust-1', DEPOT)).map((w) => w.voucher.code)).toEqual(['GALON8JTW']);
    });

    it('hides FREE_UNIT from a client that did not ask for it, shows it to one that did', async () => {
      expect((await service.myVouchers('cust-1')).map((w) => w.voucher.code)).toEqual(['GALON6JTW']);
      expect((await service.myVouchers('cust-1', false)).map((w) => w.voucher.code)).toEqual(['GALON6JTW']);
      expect(await service.myVouchers('cust-1', true)).toEqual([]);
    });
  });

  describe('grantMilestones', () => {
    const NOW = new Date('2026-12-10T00:00:00.000Z');

    it('asks for the voucher window, depot and threshold, and grants every candidate once', async () => {
      const v = await service.create(freeUnit({ validFrom: new Date('2026-12-04T17:00:00.000Z') }));
      buyers.ids = ['c1', 'c2'];
      await expect(service.grantMilestones(NOW)).resolves.toEqual({ vouchers: 1, candidates: 2, granted: 2 });
      expect(buyers.calls).toEqual([
        { since: new Date('2026-12-04T17:00:00.000Z'), until: NOW, depotId: DEPOT, minGallons: 5 },
      ]);
      expect(repo.grants.map((g) => g.customerId)).toEqual(['c1', 'c2']);
      expect(notifications.calls.map((c) => c.event)).toEqual(['VOUCHER_GRANTED', 'VOUCHER_GRANTED']);
      expect(v.id).toBeDefined();
    });

    it('uses validUntil as the end of the window when the voucher has one', async () => {
      await service.create(
        freeUnit({ validFrom: new Date('2026-12-04T17:00:00.000Z'), validUntil: new Date('2026-12-31T16:59:59.000Z') }),
      );
      await service.grantMilestones(NOW);
      expect(buyers.calls[0]!.until).toEqual(new Date('2026-12-31T16:59:59.000Z'));
    });

    it('is idempotent: a second run grants and notifies nobody new', async () => {
      await service.create(freeUnit({ validFrom: new Date('2026-12-04T17:00:00.000Z') }));
      buyers.ids = ['c1', 'c2'];
      await service.grantMilestones(NOW);
      await expect(service.grantMilestones(NOW)).resolves.toEqual({ vouchers: 1, candidates: 2, granted: 0 });
      expect(notifications.calls).toHaveLength(2);
    });

    it('skips inactive, expired, not-yet-started and threshold-less vouchers', async () => {
      await service.create(freeUnit({ code: 'OFFOFF1', active: false }));
      await service.create(freeUnit({ code: 'EXPIRED1', validUntil: new Date('2026-12-09T00:00:00.000Z') }));
      await service.create(freeUnit({ code: 'LATER001', validFrom: new Date('2026-12-11T00:00:00.000Z') }));
      await service.create(freeUnit({ code: 'NOTHRESH', grantAfterAppGallons: null }));
      await expect(service.grantMilestones(NOW)).resolves.toEqual({ vouchers: 0, candidates: 0, granted: 0 });
      expect(buyers.calls).toEqual([]);
    });

    it('fails when the buyers source fails, granting nothing', async () => {
      await service.create(freeUnit({ validFrom: new Date('2026-12-04T17:00:00.000Z') }));
      buyers.error = new Error('order-service responded 503');
      await expect(service.grantMilestones(NOW)).rejects.toThrow('order-service responded 503');
      expect(repo.grants).toEqual([]);
    });

    it('grants every returned id and THEN fails when the source says it truncated the list', async () => {
      await service.create(freeUnit({ validFrom: new Date('2026-12-04T17:00:00.000Z') }));
      buyers.ids = ['c1', 'c2'];
      buyers.truncated = true;
      const run = service.grantMilestones(NOW);
      await expect(run).rejects.toThrow(/GALON6JTW/);
      await expect(run).rejects.toThrow(/truncated/);
      expect(repo.grants.map((g) => g.customerId)).toEqual(['c1', 'c2']);
      expect(notifications.calls).toHaveLength(2);
    });

    it('still processes the other vouchers when one fails, then throws the first error with a count', async () => {
      const start = new Date('2026-12-04T17:00:00.000Z');
      await service.create(freeUnit({ code: 'GALON6JTW', validFrom: start }));
      await service.create(freeUnit({ code: 'GALON7JTW', validFrom: start }));
      buyers.ids = ['c1'];
      buyers.failOn = new Set([0]);
      const run = service.grantMilestones(NOW);
      await expect(run).rejects.toThrow('buyers call 0 failed');
      await expect(run).rejects.toThrow(/1 of 2 milestone vouchers failed/);
      expect(buyers.calls).toHaveLength(2);
      expect(repo.grants.map((g) => g.customerId)).toEqual(['c1']);
    });

    it('counts every failed voucher and keeps the first error', async () => {
      const start = new Date('2026-12-04T17:00:00.000Z');
      await service.create(freeUnit({ code: 'GALON6JTW', validFrom: start }));
      await service.create(freeUnit({ code: 'GALON7JTW', validFrom: start }));
      buyers.failOn = new Set([0]);
      buyers.truncated = true;
      const run = service.grantMilestones(NOW);
      await expect(run).rejects.toThrow(/2 of 2 milestone vouchers failed/);
      await expect(run).rejects.toThrow('buyers call 0 failed');
    });

    it('keeps granting after one customer fails, then throws naming the voucher and the count', async () => {
      await service.create(freeUnit({ validFrom: new Date('2026-12-04T17:00:00.000Z') }));
      buyers.ids = ['c1', 'c2', 'c3'];
      const realGrant = repo.grantVoucher.bind(repo);
      jest.spyOn(repo, 'grantVoucher').mockImplementation(async (v, c) => {
        if (c === 'c2') throw new Error('db down for c2');
        return realGrant(v, c);
      });
      await expect(service.grantMilestones(NOW)).rejects.toThrow(/GALON6JTW: 1 grant\(s\) failed, first: db down for c2/);
      expect(repo.grants.map((g) => g.customerId)).toEqual(['c1', 'c3']);
    });

    it('reports both a failed grant and a truncated list, and still grants the rest', async () => {
      await service.create(freeUnit({ validFrom: new Date('2026-12-04T17:00:00.000Z') }));
      buyers.ids = ['c1', 'c2', 'c3'];
      buyers.truncated = true;
      const realGrant = repo.grantVoucher.bind(repo);
      jest.spyOn(repo, 'grantVoucher').mockImplementation(async (v, c) => {
        if (c === 'c2') throw new Error('db down for c2');
        return realGrant(v, c);
      });
      const run = service.grantMilestones(NOW);
      await expect(run).rejects.toThrow(/GALON6JTW: 1 grant\(s\) failed, first: db down for c2/);
      await expect(run).rejects.toThrow(/truncated/);
      expect(repo.grants.map((g) => g.customerId)).toEqual(['c1', 'c3']);
    });

    it('fails loudly when no buyers source is wired', async () => {
      const bare = new VoucherService(repo, new FakeCustomerLookup(), notifications);
      await expect(bare.grantMilestones(NOW)).rejects.toThrow(/not configured/);
    });
  });
});
