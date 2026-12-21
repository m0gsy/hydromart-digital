import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  AUDIT_KINDS,
  KEEP_DAYS,
  KEEP_DAYS_LONG,
  HR_LONG_KEEP_SOURCE,
  LOGIN_SOURCE,
  LOGIN_TOTP_SOURCE,
  LONG_KEEP_SOURCE,
  NEVER_REFUSE,
  NOT_LONG_KEEP_SOURCE,
  REFUSE_FIRST,
  isHrLongKeep,
  isHrMustRecordFirst,
  isLongKeep,
  kindOfAction,
  mustRecordFirst,
  refuseFirstEnabled,
} from './audit-rules';

/*
 * The database sorted the rows already there with two patterns; the services file new rows with these. A row
 * the two disagree about would be kept two years by one and ten by the other, so the SQL is read here and the
 * test fails when the texts differ.
 */
const MIGRATION = readFileSync(
  join(__dirname, '../../../../services/auth-service/prisma/migrations/20261221100000_audit_trail_columns/migration.sql'),
  'utf8',
);
const sqlPattern = (operator: string): string => {
  const at = MIGRATION.indexOf(`"action" ${operator} '`);
  expect(at).toBeGreaterThan(-1);
  const start = at + `"action" ${operator} '`.length;
  return MIGRATION.slice(start, MIGRATION.indexOf("'", start));
};

describe('long-keep patterns', () => {
  it('are the same text as the SQL that sorted the rows already there', () => {
    expect(LONG_KEEP_SOURCE).toBe(sqlPattern('~*'));
    expect(NOT_LONG_KEEP_SOURCE).toBe(sqlPattern('!~*'));
  });

  it('sort sign-in rows the way the SQL did', () => {
    expect(MIGRATION).toContain(LOGIN_SOURCE);
    expect(MIGRATION).toContain(LOGIN_TOTP_SOURCE);
  });

  it('keep money, price, pay and access ten years, and the rest two', () => {
    for (const action of [
      'refunds.approve',
      'payments.staff.created',
      'payout.requests.approved',
      'pricing.rules.changed',
      'inventory.changed',
      'vouchers.created',
      'access.matrix.changed',
      'staff.role.changed',
      'api-keys.rotate',
      'settings.changed',
      'depots.owners.changed',
      'payroll.approve',
    ]) {
      expect(isLongKeep(action)).toBe(true);
    }
    for (const action of ['orders.created', 'carts.items.changed', 'notifications.read', 'profile.changed']) {
      expect(isLongKeep(action)).toBe(false);
    }
  });

  it('leave a lookup that travels as POST, and the payment-method list, out of the ten-year keep', () => {
    expect(isLongKeep('payments.quote.created')).toBe(false);
    expect(isLongKeep('walk-in.identify.created')).toBe(false);
    expect(isLongKeep('payment-methods.changed')).toBe(false);
    expect(isLongKeep('notification-prefs.changed')).toBe(false);
  });

  it('say how long each class is kept', () => {
    expect(KEEP_DAYS).toBe(730);
    expect(KEEP_DAYS_LONG).toBe(3650);
  });
});

describe('kindOfAction', () => {
  it('files a lookup over POST as a view and a file over POST as a download', () => {
    expect(kindOfAction('walk-in.quote.created')).toBe('VIEW');
    expect(kindOfAction('orders.for-orders.created')).toBe('VIEW');
    expect(kindOfAction('b2b-prospects.export.created')).toBe('DOWNLOAD');
    expect(kindOfAction('export-logs.created')).toBe('DOWNLOAD');
    // A courier's live position is a point on a route, never a change a depot reads.
    expect(kindOfAction('driver.deliveries.location')).toBe('TRACK');
    expect(kindOfAction('depots.location')).toBe('TRACK');
    expect(kindOfAction('auth.login.succeeded')).toBe('LOGIN');
    expect(kindOfAction('auth.otp.failed')).toBe('LOGIN');
    expect(kindOfAction('auth.totp.recovery_code_used')).toBe('LOGIN');
    expect(kindOfAction('auth.totp.reset')).toBe('CHANGE');
    expect(kindOfAction('auth.phone.changed')).toBe('CHANGE');
    expect(kindOfAction('refunds.approve')).toBe('CHANGE');
    expect(kindOfAction('orders.created')).toBe('CHANGE');
  });

  it('knows the six kinds the trail can hold', () => {
    expect([...AUDIT_KINDS].sort()).toEqual(['CHANGE', 'DOWNLOAD', 'INTENT', 'LOGIN', 'REFUSED', 'TRACK', 'VIEW']);
  });
});

describe('what is refused when the trail is down', () => {
  it('is money, price, pay and the structure of what things cost', () => {
    for (const action of [
      'payments.refund.approve',
      'payout.hq.release.created',
      'payout.hq.withdrawals.paid',
      'expenses.approve',
      'settings.changed',
      'depots.daily-close',
      'depots.monthly-close.reopen',
      'orders.walk-in.void',
      'vouchers.created',
      'products.changed',
      'depots.price-overrides',
      'price-overrides.approve',
      'cashbook.created',
      'depots.qris',
      'depots.owners',
      'approvals.decide',
      'sales-import.created',
      'loyalty.adjust.created',
      'partner-bills.paid',
      'tax-settings.changed',
    ]) {
      expect(mustRecordFirst(action)).toBe(true);
    }
  });

  it('is never a counter sale or any leg of it, nor the courier cash, a customer or an access change', () => {
    for (const action of [
      'orders.walk-in.created',
      'orders.walk-in.quote.created',
      'orders.walk-in.identify.created',
      'orders.checkout.created',
      'payments.created',
      'payments.staff.created',
      'payments.confirm',
      'cashier-shifts.created',
      'cashier-shifts.close',
      'driver.settlement.created',
      'shift-handovers.created',
      'access.matrix.changed',
      'staff.invite.created',
      'api-keys.rotate',
      'carts.items.created',
      'orders.created',
      'auth.login.succeeded',
    ]) {
      expect(mustRecordFirst(action)).toBe(false);
    }
  });

  it('keeps the two lists apart, so one wrong entry cannot take the counter down', () => {
    for (const action of NEVER_REFUSE) expect(REFUSE_FIRST.has(action)).toBe(false);
    for (const action of REFUSE_FIRST) expect(action).not.toContain('.internal.');
  });

  it('is kept ten years, whether or not its name says money, and so is the row written before it', () => {
    for (const action of REFUSE_FIRST) {
      expect(isLongKeep(action)).toBe(true);
      expect(isLongKeep(`${action}.requested`)).toBe(true);
    }
    expect(isLongKeep('products.changed')).toBe(true);
    expect(isLongKeep('order-disputes.resolve')).toBe(true);
  });

  it('is a list of a believable size (the route list read on 21 Dec 2026 gave 89 distinct actions)', () => {
    expect(REFUSE_FIRST.size).toBeGreaterThan(80);
    expect(REFUSE_FIRST.size).toBeLessThan(120);
  });
});

describe("hr-service's own trail", () => {
  const HR_MIGRATION = readFileSync(
    join(__dirname, '../../../../services/hr-service/prisma/migrations/20261221100000_audit_trail_columns/migration.sql'),
    'utf8',
  );

  it('keeps pay the same ten years the SQL sorted the rows already there by', () => {
    expect(HR_MIGRATION).toContain(HR_LONG_KEEP_SOURCE);
  });

  it('keeps pay, loans, allowances, bonuses, HR settings and the pay rate ten years, a refused attempt too', () => {
    for (const action of [
      'POST payroll/:id/approve',
      'POST payroll/generate',
      'PATCH employees/:id',
      'POST employees/import',
      'DELETE bonuses/:id',
      'PATCH loan-requests/:id/decide',
      'PUT hr/settings',
      'DENIED PATCH employees/:id',
    ]) {
      expect(isHrLongKeep(action)).toBe(true);
    }
    for (const action of ['POST leave', 'POST attendance/manual', 'PATCH announcements/:id', 'POST employees/:id/face/enroll']) {
      expect(isHrLongKeep(action)).toBe(false);
    }
  });

  it('writes pay first, and not a refused attempt, a leave, an attendance or a login account', () => {
    for (const action of ['POST payroll/:id/pay', 'POST payroll/generate-batch', 'PATCH employees/:id', 'POST loans', 'PUT hr/settings']) {
      expect(isHrMustRecordFirst(action)).toBe(true);
    }
    for (const action of ['DENIED POST payroll/:id/pay', 'POST leave', 'POST attendance/manual', 'POST employees/:id/account', 'PATCH attendance/:id/decide']) {
      expect(isHrMustRecordFirst(action)).toBe(false);
    }
  });
});

describe('the break-glass for the refuse-first rule', () => {
  it('keeps the rule unless the environment says "off", whatever the case or the spaces', () => {
    expect(refuseFirstEnabled({})).toBe(true);
    expect(refuseFirstEnabled({ AUDIT_REFUSE_FIRST: '' })).toBe(true);
    expect(refuseFirstEnabled({ AUDIT_REFUSE_FIRST: 'on' })).toBe(true);
    expect(refuseFirstEnabled({ AUDIT_REFUSE_FIRST: 'false' })).toBe(true);
    expect(refuseFirstEnabled({ AUDIT_REFUSE_FIRST: 'off' })).toBe(false);
    expect(refuseFirstEnabled({ AUDIT_REFUSE_FIRST: ' OFF ' })).toBe(false);
  });

  it('reads the process environment when it is not handed one', () => {
    const saved = process.env.AUDIT_REFUSE_FIRST;
    try {
      process.env.AUDIT_REFUSE_FIRST = 'off';
      expect(refuseFirstEnabled()).toBe(false);
      delete process.env.AUDIT_REFUSE_FIRST;
      expect(refuseFirstEnabled()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.AUDIT_REFUSE_FIRST;
      else process.env.AUDIT_REFUSE_FIRST = saved;
    }
  });
});
