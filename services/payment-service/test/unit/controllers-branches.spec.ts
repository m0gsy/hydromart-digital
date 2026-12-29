import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';

import { StoragePort } from '../../src/application/ports/storage.port';
import { PaymentController } from '../../src/modules/payment.controller';
import { TaxController } from '../../src/modules/tax.controller';
import { HealthController } from '../../src/modules/health.controller';
import type { PaymentService } from '../../src/application/services/payment.service';
import type { PaymentProofRetentionService } from '../../src/application/services/payment-proof-retention.service';
import type { TaxSettingsService } from '../../src/application/services/tax-settings.service';
import type { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import type { AuthenticatedUser } from '@hydromart/platform';

// Delegate-assert: the controllers are thin — every handler forwards to a service
// method and returns its result. These specs assert the wiring (args, return
// pass-through, query→Date mapping branches) with a mocked service. No Nest DI.

const user = { sub: 'user-1' } as AuthenticatedUser;
const ISO = '2026-08-03T01:00:00.000Z';

describe('PaymentController', () => {
  const svc = {
    remindStalePending: jest.fn(),
    flagUnconfirmed: jest.fn(),
    initiate: jest.fn(),
    listForCustomer: jest.fn(),
    listAll: jest.fn(),
    listForOrders: jest.fn(),
    refundCountsByCustomer: jest.fn(),
    refundedTotalByDepot: jest.fn().mockResolvedValue([]),
    refundedByOrder: jest.fn().mockResolvedValue([]),
    moneyByDepot: jest.fn().mockResolvedValue({ rows: [] }),
    unsettledByMethod: jest.fn(),
    revenueByMethod: jest.fn(),
    cashCollected: jest.fn(),
    depotCashCollected: jest.fn(),
    voidForOrder: jest.fn(),
    expireStalePending: jest.fn(),
    cancelForOrder: jest.fn(),
    requestRefundForOrder: jest.fn(),
    listRefundQueue: jest.fn(),
    getForCustomer: jest.fn(),
    attachProof: jest.fn(),
    confirm: jest.fn(),
    fail: jest.fn(),
    refund: jest.fn(),
    approveRefund: jest.fn(),
    rejectRefund: jest.fn(),
    handleWebhook: jest.fn(),
    availableMethods: jest.fn(),
    listForOrderAs: jest.fn(),
    getForStaff: jest.fn(),
    exportPerson: jest.fn(),
  };
  // K2.1b: the controller now owns a storage port. `put` resolves to a URL by default;
  // the tests that care about the failure arm override it.
  const storage = {
    put: jest.fn(),
    remove: jest.fn().mockResolvedValue(undefined),
    signedUrl: jest.fn(),
  };
  const proofRetention = { purgeOlderThan: jest.fn().mockResolvedValue({ purged: 4 }) };
  const controller = new PaymentController(
    svc as unknown as PaymentService,
    proofRetention as unknown as PaymentProofRetentionService,
    storage as unknown as StoragePort,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    Object.values(svc).forEach((fn) => fn.mockResolvedValue('RESULT'));
  });

  it('answers a PDP export with one person’s payments (F-019)', async () => {
    expect(await controller.pdpExport({ customerId: 'c1' })).toBe('RESULT');
    expect(svc.exportPerson).toHaveBeenCalledWith('c1');
  });

  // UU PDP: the retention sweep hands over the policy's cutoff and gets the count back.
  it('purges receipt photos older than the policy cutoff and reports how many', async () => {
    const cutoff = '2025-09-25T00:00:00.000Z';
    await expect(controller.purgeProofs({ cutoff })).resolves.toEqual({ purged: 4 });
    expect(proofRetention.purgeOlderThan).toHaveBeenCalledWith(new Date(cutoff));
  });

  // O5: the screen needs one answer to "which methods can this take", and there was no
  // endpoint that could give it — so it offered all five and let two fail at the gateway.
  it('answers which payment methods are available', async () => {
    svc.availableMethods.mockResolvedValue({
      CASH: true,
      TRANSFER: true,
      QRIS: true,
      EWALLET: false,
      VA: false,
    });
    expect(await controller.methods()).toMatchObject({ EWALLET: false, VA: false });
    expect(svc.availableMethods).toHaveBeenCalled();
  });

  it('initiate forwards the customer id + dto', async () => {
    const dto = { orderId: 'o1', method: 'CASH', amount: 45000 } as never;
    expect(await controller.initiate(user, dto)).toBe('RESULT');
    expect(svc.initiate).toHaveBeenCalledWith('user-1', dto);
  });

  it('staff initiate bills the buyer in the body, not the cashier holding the token', async () => {
    const dto = { orderId: 'o1', method: 'CASH', amount: 45000, customerId: 'buyer-9' };
    expect(
      await controller.initiateForCustomer(dto as never, 'Bearer cashier-token', user as never),
    ).toBe('RESULT');
    // atCounter marks it a counter sale, which changes the CASH instruction copy.
    // C2: the cashier's own bearer rides along so the service can ask depot-service which
    // drawer THEY have open. It is not a body field on purpose — a body that could name the
    // shift could name somebody else's till.
    // PAY-4: and `staffFor` says the ownership check does not apply here — the cashier is
    // not the buyer, and their right to ring this up is `paymentSettle` on the route.
    // And `staffActor` is the caller, so the service can hold the ORDER to their depot: the
    // capability alone says nothing about whose order it is.
    expect(svc.initiate).toHaveBeenCalledWith('buyer-9', {
      ...dto,
      atCounter: true,
      staffFor: true,
      authorization: 'Bearer cashier-token',
      staffActor: user,
    });
  });

  it('list scopes to the current customer', async () => {
    const query = { page: 1 } as never;
    expect(await controller.list(user, query)).toBe('RESULT');
    expect(svc.listForCustomer).toHaveBeenCalledWith('user-1', query);
  });

  // AUTHZ-B2: the staff route goes through `listForOrderAs`, which is the one that knows the
  // caller. The internal route below still uses the unscoped read, on purpose.
  it('listForOrder forwards the caller so the order depot can be checked', async () => {
    expect(await controller.listForOrder(user, 'order-9')).toBe('RESULT');
    expect(svc.listForOrderAs).toHaveBeenCalledWith('order-9', user);
    expect(svc.listAll).not.toHaveBeenCalled();
  });

  /*
   * delivery-service asks this one when it decides cash-on-delivery, and it must be the
   * SAME read as the staff route — a second query here is a second answer waiting to
   * disagree about whether the courier collects.
   */
  it('the internal twin runs the identical query as the staff route', async () => {
    expect(await controller.listForOrderInternal('order-9')).toBe('RESULT');
    expect(svc.listAll).toHaveBeenCalledWith({ orderId: 'order-9', limit: 20 });
  });

  it('listForOrders forwards the id set from the body', async () => {
    const who = { sub: 'k', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    expect(await controller.listForOrders(who, { orderIds: ['o1', 'o2'] })).toBe('RESULT');
    // PAY-2: the caller travels with the ids, so the service can refuse another depot's.
    expect(svc.listForOrders).toHaveBeenCalledWith(['o1', 'o2'], who);
  });

  // CA-2-59: internal key, not a user capability — the caller is dashboard-service and it
  // holds no token for any of these depots. Same comma-splitting shape as hr-service.
  it('depotRefunds splits the id list, trimming blanks (CA-2-59)', async () => {
    const from = '2026-06-30T17:00:00.000Z';
    const to = '2026-07-31T17:00:00.000Z';
    await controller.depotRefunds({ depotIds: ' d1 , ,d2,', from, to } as never);
    expect(svc.refundedTotalByDepot).toHaveBeenCalledWith(
      ['d1', 'd2'],
      new Date(from),
      new Date(to),
    );
  });

  it('depotRefundsByOrder splits the ids and passes the window (PLP-13)', async () => {
    svc.refundedByOrder.mockResolvedValueOnce([{ depotId: 'd1', orderId: 'o1', refundedIdr: 5 }]);
    const out = await controller.depotRefundsByOrder({
      depotIds: ' d1 ,d2',
      from: '2026-06-30T17:00:00.000Z',
      to: '2026-07-31T17:00:00.000Z',
    } as never);
    expect(out).toEqual([{ depotId: 'd1', orderId: 'o1', refundedIdr: 5 }]);
    expect(svc.refundedByOrder).toHaveBeenCalledWith(
      ['d1', 'd2'],
      new Date('2026-06-30T17:00:00.000Z'),
      new Date('2026-07-31T17:00:00.000Z'),
    );
  });

  it('depotMoney splits the depots and passes the kind and the window (HD-6 H2)', async () => {
    await controller.depotMoney({
      kind: 'collected',
      depotIds: 'd1,d2',
      from: '2026-10-31T17:00:00.000Z',
      to: '2026-11-30T17:00:00.000Z',
    } as never);
    expect(svc.moneyByDepot).toHaveBeenCalledWith(
      'collected',
      ['d1', 'd2'],
      new Date('2026-10-31T17:00:00.000Z'),
      new Date('2026-11-30T17:00:00.000Z'),
    );
  });

  it('refundCounts maps the ISO window to Dates and wraps the rows', async () => {
    svc.refundCountsByCustomer.mockResolvedValueOnce([
      { customerId: 'c1', refunds: 4, amountIdr: 240000 },
    ]);
    const out = await controller.refundCounts({
      from: '2026-07-01T00:00:00.000Z',
      to: '2026-08-01T00:00:00.000Z',
      minRefunds: 3,
    });
    expect(svc.refundCountsByCustomer).toHaveBeenCalledWith(
      new Date('2026-07-01T00:00:00.000Z'),
      new Date('2026-08-01T00:00:00.000Z'),
      3,
    );
    expect(out).toEqual({ customers: [{ customerId: 'c1', refunds: 4, amountIdr: 240000 }] });
  });

  it('unsettledByMethod maps a present from/to window to Dates', async () => {
    await controller.unsettledByMethod({ from: '2026-01-01', to: '2026-01-31' } as never);
    expect(svc.unsettledByMethod).toHaveBeenCalledWith({
      from: new Date('2026-01-01'),
      to: new Date('2026-01-31'),
    });
  });

  it('unsettledByMethod passes undefined when the window is absent', async () => {
    await controller.unsettledByMethod({} as never);
    expect(svc.unsettledByMethod).toHaveBeenCalledWith({ from: undefined, to: undefined });
  });

  it('revenueByMethod maps a present from/to window to Dates', async () => {
    await controller.revenueByMethod({ from: '2026-02-01', to: '2026-02-28' } as never);
    expect(svc.revenueByMethod).toHaveBeenCalledWith({
      from: new Date('2026-02-01'),
      to: new Date('2026-02-28'),
    });
  });

  it('revenueByMethod passes undefined when the window is absent', async () => {
    await controller.revenueByMethod({} as never);
    expect(svc.revenueByMethod).toHaveBeenCalledWith({ from: undefined, to: undefined });
  });

  // The sweep's twin. Same aggregate, flattened to the row shape the spreadsheet writer
  // takes — if this drifted from order-service's rows the report would have two layouts.
  it('internalExportRows flattens the method aggregate to label/orders/revenue', async () => {
    svc.revenueByMethod.mockResolvedValue([{ method: 'CASH', amount: 50000, count: 3 }]);
    await expect(controller.internalExportRows({} as never)).resolves.toEqual({
      rows: [{ label: 'CASH', orders: 3, revenue: 50000 }],
    });
    expect(svc.revenueByMethod).toHaveBeenLastCalledWith({ from: undefined, to: undefined });
  });

  it('internalExportRows maps a present window to Dates', async () => {
    svc.revenueByMethod.mockResolvedValue([]);
    await controller.internalExportRows({ from: '2026-02-01', to: '2026-02-28' } as never);
    expect(svc.revenueByMethod).toHaveBeenLastCalledWith({
      from: new Date('2026-02-01'),
      to: new Date('2026-02-28'),
    });
  });

  // Shift close reads this. An open window means "everything so far", which is what a
  // depot's running total is before anyone has closed anything.
  // K2.2: the scheduler's route. crond holds no bearer, so this is internal-key only.
  it('expirePending runs the stale-payment sweep and returns its verdict', async () => {
    svc.expireStalePending.mockResolvedValue({ expired: 2, failed: 0, ok: true });
    await expect(controller.expirePending()).resolves.toEqual({ expired: 2, failed: 0, ok: true });
    expect(svc.expireStalePending).toHaveBeenCalledWith(expect.any(Date));
  });

  it('remindPending runs the reminder sweep and returns its verdict', async () => {
    svc.remindStalePending.mockResolvedValue({ reminded: 3, failed: 0, ok: true });
    await expect(controller.remindPending()).resolves.toEqual({ reminded: 3, failed: 0, ok: true });
    expect(svc.remindStalePending).toHaveBeenCalledWith(expect.any(Date));
  });

  it('flagUnconfirmed runs the reconciliation sweep and returns its verdict', async () => {
    svc.flagUnconfirmed.mockResolvedValue({ flagged: 1, failed: 0, ok: true });
    await expect(controller.flagUnconfirmed()).resolves.toEqual({ flagged: 1, failed: 0, ok: true });
    expect(svc.flagUnconfirmed).toHaveBeenCalledWith(expect.any(Date));
  });

  it('depotCash forwards the window, open at both ends when unbounded', async () => {
    await controller.depotCash({ depotId: 'depot-1' } as never);
    expect(svc.depotCashCollected).toHaveBeenCalledWith(
      'depot-1',
      { from: undefined, to: undefined },
      undefined,
    );
    await controller.depotCash({ depotId: 'depot-1', from: ISO, to: ISO } as never);
    expect(svc.depotCashCollected).toHaveBeenLastCalledWith(
      'depot-1',
      { from: new Date(ISO), to: new Date(ISO) },
      undefined,
    );
  });

  // C2: a shift close names itself, and that is what turns "this depot's window" into
  // "this drawer". Two cashiers open at once used to each claim the whole window.
  it('depotCash forwards the shift when the caller is a shift close', async () => {
    await controller.depotCash({
      depotId: 'depot-1',
      from: ISO,
      to: ISO,
      cashierShiftId: 'shift-7',
    } as never);
    expect(svc.depotCashCollected).toHaveBeenLastCalledWith(
      'depot-1',
      { from: new Date(ISO), to: new Date(ISO) },
      'shift-7',
    );
  });

  // The actor is the service, not a person: a counter void must not need a MANAGER at the
  // depot, and `refundIssue` rightly excludes whoever took the cash.
  // K2.3: a separate route from void-for-order, and attributed the same way — the caller
  // is a service, not a person holding a token.
  it('requestRefundForOrder is attributed to order-service', async () => {
    svc.requestRefundForOrder.mockResolvedValue(null);
    await controller.requestRefundForOrder({ orderId: 'order-9', reason: 'Gagal' } as never);
    expect(svc.requestRefundForOrder).toHaveBeenCalledWith('order-9', 'Gagal', 'order-service');
  });

  it('cancelForOrder is attributed to order-service, not a token holder', async () => {
    svc.cancelForOrder.mockResolvedValue(null);
    await controller.cancelForOrder({ orderId: 'order-9', reason: 'Dibatalkan' } as never);
    expect(svc.cancelForOrder).toHaveBeenCalledWith('order-9', 'Dibatalkan', 'order-service');
  });

  it('voidForOrder is attributed to order-service, not a token holder', async () => {
    await controller.voidForOrder({ orderId: 'order-9', reason: 'Salah ukuran' } as never);
    expect(svc.voidForOrder).toHaveBeenCalledWith('order-9', 'Salah ukuran', 'order-service');
  });

  /*
   * CA-4-03. This route stopped having exactly one caller. delivery-service now uses it
   * when a courier hands cash back at the door, and the payment history was recording
   * `order-service` for both — naming the wrong actor on a money reversal, which is the
   * same class of defect the audit raised as CA-2-67.
   *
   * The default above stays, so the counter-void caller is untouched.
   */
  it('records who actually reversed it when the caller says so', async () => {
    await controller.voidForOrder({
      orderId: 'order-9',
      reason: 'Kurir mengembalikan tunai di tempat',
      changedBy: 'courier-42',
    } as never);
    expect(svc.voidForOrder).toHaveBeenCalledWith(
      'order-9',
      'Kurir mengembalikan tunai di tempat',
      'courier-42',
    );
  });

  it('cashCollectedByOrder forwards the order ids from the body', async () => {
    await controller.cashCollectedByOrder({ orderIds: ['o1', 'o2'] } as never);
    expect(svc.cashCollected).toHaveBeenCalledWith(['o1', 'o2']);
  });

  // Both routes now answer off the one per-order read: the GET is what delivery-service
  // settles against (C1), and it needs the split, not just the total.
  it('cashCollected forwards the order ids from the query', async () => {
    const who = { sub: 'k', role: 'STAFF_DEPOT', depotId: 'd1' } as never;
    await controller.cashCollected(who, { orderIds: ['o3', 'o4'] } as never);
    expect(svc.cashCollected).toHaveBeenCalledWith(['o3', 'o4'], who);
  });

  it('listRefundQueue forwards the query', async () => {
    const query = { limit: 5 } as never;
    await controller.listRefundQueue(query, user);
    expect(svc.listRefundQueue).toHaveBeenCalledWith(query, user);
  });

  it('get scopes to the current customer', async () => {
    await controller.get(user, 'pay-1');
    expect(svc.getForCustomer).toHaveBeenCalledWith('user-1', 'pay-1');
  });

  it('confirm forwards id, actor and cashReceived', async () => {
    await controller.confirm(user, 'pay-1', { cashReceived: 50000 } as never);
    // K2.9: undefined, not a date — an online confirmation claims no capture time, and the
    // service reads that as "now".
    expect(svc.confirm).toHaveBeenCalledWith('pay-1', 'user-1', 50000, undefined, user);
  });

  // K2.9: an offline-queued COD carries the moment the courier took the notes. Parsed here,
  // clamped in the service — shift close reads `paidAt` to decide whose drawer they are in.
  it('confirm parses an offline capture time and hands it over as a Date', async () => {
    await controller.confirm(user, 'pay-1', {
      cashReceived: 50000,
      capturedAt: '2026-08-24T09:00:00.000Z',
    } as never);
    expect(svc.confirm).toHaveBeenCalledWith(
      'pay-1',
      'user-1',
      50000,
      new Date('2026-08-24T09:00:00.000Z'),
      // AUTHZ-2: the caller rides along so the service can refuse another depot's money.
      user,
    );
  });

  it('fail forwards id and actor', async () => {
    await controller.fail(user, 'pay-1');
    expect(svc.fail).toHaveBeenCalledWith('pay-1', 'user-1', user);
  });

  it('refund forwards id, actor and reason', async () => {
    await controller.refund(user, 'pay-1', { reason: 'cancelled' } as never);
    expect(svc.refund).toHaveBeenCalledWith('pay-1', 'user-1', 'cancelled', user, undefined);
  });

  it('refund forwards a part-refund amount (DEP-26)', async () => {
    await controller.refund(user, 'pay-1', { reason: 'overcharged', amountIdr: 20000 } as never);
    expect(svc.refund).toHaveBeenCalledWith('pay-1', 'user-1', 'overcharged', user, 20000);
  });

  it('approveRefund forwards id and actor', async () => {
    await controller.approveRefund(user, 'pay-1');
    expect(svc.approveRefund).toHaveBeenCalledWith('pay-1', 'user-1', { isSuperAdmin: false, user });
  });

  it('approveRefund tells the service when the approver is the superuser (PPA-04 exemption)', async () => {
    const root = { ...user, role: 'SUPER_ADMIN' } as never;
    await controller.approveRefund(root, 'pay-1');
    expect(svc.approveRefund).toHaveBeenLastCalledWith('pay-1', 'user-1', {
      isSuperAdmin: true,
      user: root,
    });
  });

  it('rejectRefund forwards id, actor and reason', async () => {
    await controller.rejectRefund(user, 'pay-1', { reason: 'invalid' } as never);
    expect(svc.rejectRefund).toHaveBeenCalledWith('pay-1', 'user-1', 'invalid', user);
  });

  it('webhook forwards the signed payload', async () => {
    const dto = { reference: 'REF', event: 'PAID', signature: 'sig' } as never;
    await controller.webhook(dto);
    expect(svc.handleWebhook).toHaveBeenCalledWith(dto);
  });

  /*
   * K2.1b · the three arms the happy path never walks: no file at all, bytes that are not
   * an image, and a bucket that is down. Each one is a different sentence to the customer,
   * and the third is a 503 rather than a 500 because they did nothing wrong.
   */
  describe('uploadProof', () => {
    const user = { sub: 'cust-1' } as never;
    const id = '00000000-0000-4000-8000-0000000000aa';
    /** A 1x1 PNG — the sniffer reads the IHDR, not just the magic bytes. */
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
        '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );

    it('refuses a request with no file at all', async () => {
      await expect(controller.uploadProof(user, id, undefined)).rejects.toThrow('file is required');
      expect(storage.put).not.toHaveBeenCalled();
    });

    it('refuses bytes that are not an image the bucket may serve back', async () => {
      const file = { buffer: Buffer.from('<svg onload=alert(1)>') } as never;
      await expect(controller.uploadProof(user, id, file)).rejects.toThrow('unsupported file type');
      expect(storage.put).not.toHaveBeenCalled();
    });

    it('answers a storage outage with 503 and a sentence, not a bare 500', async () => {
      storage.put.mockRejectedValueOnce(new Error('bucket unreachable'));
      await expect(controller.uploadProof(user, id, { buffer: png } as never)).rejects.toThrow(
        /Penyimpanan bukti bayar/,
      );
    });

    it('stores the receipt and attaches it to the payment', async () => {
      storage.put.mockResolvedValueOnce({ url: 'https://cdn/payment-proof/a.png', key: 'k' });
      svc.attachProof.mockResolvedValueOnce({ proofUrl: 'https://cdn/payment-proof/a.png' });
      await controller.uploadProof(user, id, { buffer: png } as never);
      expect(svc.attachProof).toHaveBeenCalledWith('cust-1', id, 'https://cdn/payment-proof/a.png');
      // First receipt: nothing to clean up.
      expect(storage.remove).not.toHaveBeenCalled();
    });

    // HD-4 (PAY-5 bug): the first receipt wins, so a second upload stores nothing, and one that
    // lost a race deletes its OWN file, never the receipt the row still names.
    it('stores nothing when the payment already holds a receipt', async () => {
      svc.getForCustomer.mockResolvedValue({ proofUrl: 'https://cdn/payment-proof/old.png' });
      await expect(controller.uploadProof(user, id, { buffer: png } as never)).resolves.toEqual({
        proofUrl: 'https://cdn/payment-proof/old.png',
      });
      expect(storage.put).not.toHaveBeenCalled();
      expect(svc.attachProof).not.toHaveBeenCalled();
      expect(storage.remove).not.toHaveBeenCalled();
    });

    it('deletes its own file when another receipt won the race, and survives a refused delete', async () => {
      svc.getForCustomer.mockResolvedValue({ proofUrl: null });
      svc.attachProof.mockResolvedValue({ proofUrl: 'https://cdn/payment-proof/winner.png' });
      storage.put.mockResolvedValue({ url: 'https://cdn/payment-proof/new.png', key: 'k' });
      await controller.uploadProof(user, id, { buffer: png } as never);
      expect(storage.remove).toHaveBeenCalledWith('payment-proof/new.png');
      expect(storage.remove).not.toHaveBeenCalledWith('payment-proof/winner.png');

      storage.remove.mockRejectedValueOnce(new Error('denied'));
      await expect(controller.uploadProof(user, id, { buffer: png } as never)).resolves.toEqual({
        proofUrl: 'https://cdn/payment-proof/winner.png',
      });
      // A URL the bucket did not hand out is left alone rather than guessed at.
      storage.remove.mockClear();
      storage.put.mockResolvedValue({ url: 'typed-by-hand', key: 'k' });
      await controller.uploadProof(user, id, { buffer: png } as never);
      expect(storage.remove).not.toHaveBeenCalled();
    });
  });

  // PAY-1: the receipt is read through a link that expires, after the depot check.
  describe('proofLink', () => {
    const staff = { sub: 'k', role: 'KEPALA_DEPOT', depotId: 'd1' } as never;
    const id = '00000000-0000-4000-8000-0000000000bb';

    // ProofLinkInterceptor signs it on the way out (proof-link.interceptor.spec.ts).
    it('answers the receipt after the depot check', async () => {
      svc.getForStaff.mockResolvedValue({ proofUrl: 'https://cdn/payment-proof/a.png' });
      await expect(controller.proofLink(staff, id)).resolves.toEqual({
        proofUrl: 'https://cdn/payment-proof/a.png',
      });
      expect(svc.getForStaff).toHaveBeenCalledWith(id, staff);
    });

    it('answers null when there is no receipt to sign', async () => {
      svc.getForStaff.mockResolvedValue({ proofUrl: null });
      await expect(controller.proofLink(staff, id)).resolves.toEqual({ proofUrl: null });
      svc.getForStaff.mockResolvedValue({ proofUrl: 'no-key-here' });
      await expect(controller.proofLink(staff, id)).resolves.toEqual({ proofUrl: null });
    });
  });
});

describe('TaxController', () => {
  const record = {
    ppnPercent: 11,
    priceIncludesTax: true,
    invoiceFormat: 'INV',
    companyName: 'HM',
    npwp: '00',
    address: 'JKT',
    updatedAt: new Date('2026-01-01'),
  };
  const svc = { get: jest.fn(), update: jest.fn() };
  const controller = new TaxController(svc as unknown as TaxSettingsService);
  const finance = { sub: 'f', role: 'FINANCE' } as never;

  beforeEach(() => jest.clearAllMocks());

  it('get maps the record through the DTO', async () => {
    svc.get.mockResolvedValue(record);
    const out = await controller.get(finance);
    expect(out.ppnPercent).toBe(11);
    expect(out.updatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('rate: hands order-service only the rate and the rounding, never the company identity', async () => {
    svc.get.mockResolvedValue({ ...record, taxRounding: 'HALF_EVEN' });
    await expect(controller.rate()).resolves.toEqual({ ppnPercent: 11, taxRounding: 'HALF_EVEN' });
  });

  it('update forwards the dto and maps the result', async () => {
    // CA-2-53: the version the edit started from travels beside the body.
    const dto = { ppnPercent: 12, seenUpdatedAt: '2026-09-09T10:00:00.000Z' } as never;
    svc.update.mockResolvedValue({ ...record, ppnPercent: 12 });
    const out = await controller.update(dto, finance);
    // The version is not a column: passed on with the rest it reached Prisma, which refused the save.
    expect(svc.update).toHaveBeenCalledWith({ ppnPercent: 12 }, '2026-09-09T10:00:00.000Z', undefined);
    expect(out.ppnPercent).toBe(12);
  });

  it('rate: answers for the depot that serves the order', async () => {
    svc.get.mockResolvedValue({ ...record, taxRounding: 'HALF_UP' });
    await controller.rate('d1');
    expect(svc.get).toHaveBeenCalledWith('d1');
  });

  // Owner, 2026-12-29: a franchise owner sets the tax of their own depot. The network's row is what every
  // depot without its own uses, so it is not theirs.
  it('lets a franchise owner read and set their own depot’s, never the network’s or another’s', async () => {
    const owner = { sub: 'o', role: 'FRANCHISE_OWNER', depotIds: ['d1'] } as never;
    const dto = { ppnPercent: 11 } as never;
    svc.get.mockResolvedValue(record);
    svc.update.mockResolvedValue({ ...record, depotId: 'd1' });
    await controller.get(owner, 'd1');
    expect((await controller.update(dto, owner, 'd1')).depotId).toBe('d1');
    expect(svc.update).toHaveBeenCalledWith({ ppnPercent: 11 }, undefined, 'd1');
    for (const depot of ['d2', undefined]) {
      await expect(controller.get(owner, depot)).rejects.toThrow(ForbiddenException);
      await expect(controller.update(dto, owner, depot)).rejects.toThrow(ForbiddenException);
    }
    expect(svc.get).toHaveBeenCalledTimes(1);
    expect(svc.update).toHaveBeenCalledTimes(1);
  });
});

describe('HealthController', () => {
  it('reports ok when the database probe succeeds', async () => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
    const controller = new HealthController(prisma as unknown as PrismaService);
    const out = await controller.check();
    expect(out.status).toBe('ok');
    expect(out.checks.database).toBe('up');
  });

  it('throws 503 with a down check when the database probe fails', async () => {
    const prisma = { $queryRaw: jest.fn().mockRejectedValue(new Error('no db')) };
    const controller = new HealthController(prisma as unknown as PrismaService);
    await expect(controller.check()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
