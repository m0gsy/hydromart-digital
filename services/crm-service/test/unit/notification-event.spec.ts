import {
  APPROVER_CAP_FOR_EVENT,
  NOTIFICATION_TEMPLATES,
  NotificationEvent,
  OPS_EVENTS,
  PERSONAL_OPS_EVENTS,
  OVERSEER_EVENTS,
  PREFERRED_ROLES_FOR_EVENT,
  STAFF_TOGGLE_FOR_EVENT,
  UNADDRESSED_DECISION_EVENTS,
  renderMessage,
  templateFor,
} from '../../src/domain/notification-event';

describe('decisions that reach everybody who may make them', () => {
  it('maps leave, kasbon, a depot approval and stage two of leave to the capability that decides them', () => {
    expect(APPROVER_CAP_FOR_EVENT[NotificationEvent.LEAVE_SUBMITTED]).toBe('leaveApprove');
    expect(APPROVER_CAP_FOR_EVENT[NotificationEvent.LEAVE_WAITING_HR]).toBe('hrAdmin');
    expect(APPROVER_CAP_FOR_EVENT[NotificationEvent.LOAN_REQUEST_SUBMITTED]).toBe('kasbonApprove');
    expect(APPROVER_CAP_FOR_EVENT[NotificationEvent.APPROVAL_REQUESTED]).toBe('approvals');
    expect(PREFERRED_ROLES_FOR_EVENT[NotificationEvent.LEAVE_WAITING_HR]).toEqual(['HR']);
  });

  it('keeps the legacy per-person rows private and reads the new unaddressed ones by capability', () => {
    expect([...UNADDRESSED_DECISION_EVENTS].sort()).toEqual(
      [
        NotificationEvent.APPROVAL_REQUESTED,
        NotificationEvent.LEAVE_SUBMITTED,
        NotificationEvent.LEAVE_WAITING_HR,
        NotificationEvent.LOAN_REQUEST_SUBMITTED,
        NotificationEvent.REFUND_REQUESTED,
        NotificationEvent.STAFF_BORROW_REQUESTED,
      ].sort(),
    );
    for (const event of UNADDRESSED_DECISION_EVENTS) {
      expect(PERSONAL_OPS_EVENTS).toContain(event);
      // The feed reads such a row by the capability that decides it, so every one of them names one.
      expect(APPROVER_CAP_FOR_EVENT[event]).toBeDefined();
    }
  });

  it('files stage two of a leave as a decision too, so a depot reader needs the depot AND the capability', () => {
    // Without this it would be an ordinary depot alert, and a manager of one depot would read the leave of
    // somebody who belongs to none of theirs.
    expect(PERSONAL_OPS_EVENTS).toContain(NotificationEvent.LEAVE_WAITING_HR);
  });

  it('files an announcement per person, so it is personal, and a rejected punch too', () => {
    expect(PERSONAL_OPS_EVENTS).toContain(NotificationEvent.HR_ANNOUNCEMENT);
    expect(PERSONAL_OPS_EVENTS).toContain(NotificationEvent.ATTENDANCE_REJECTED);
    expect(OPS_EVENTS).toContain(NotificationEvent.LEAVE_WAITING_HR);
    expect(OPS_EVENTS).toContain(NotificationEvent.ATTENDANCE_REJECTED);
  });
});

describe('notification event catalogue', () => {
  it('has a non-empty template for every event', () => {
    for (const event of Object.values(NotificationEvent)) {
      expect(templateFor(event).length).toBeGreaterThan(0);
    }
  });

  it('leaves an unknown token intact so a typo is visible', () => {
    expect(renderMessage('Hi {{name}}, {{oops}}', { name: 'Budi' })).toBe('Hi Budi, {{oops}}');
  });

  it('says "depot" once when the depot name already starts with it', () => {
    expect(renderMessage('Laporan depot {{depot}}: 3 galon', { depot: 'Depot Cikini' })).toBe('Laporan Depot Cikini: 3 galon');
    expect(renderMessage('Laporan depot {{depot}}: 3 galon', { depot: 'Cikini' })).toBe('Laporan depot Cikini: 3 galon');
  });
});

/*
 * The token names a template asks for and the ones an emitting service sends are agreed in
 * two different repositories' worth of code, and a mismatch is silent: `renderMessage` leaves
 * an unknown `{{token}}` in the text, so the customer or the depot reads it verbatim. These
 * render each message with exactly the vars the emitter sends and refuse a leftover token.
 */
describe('emitter and template agree on the tokens', () => {
  const render = (event: NotificationEvent, vars: Record<string, string>, locale: 'id' | 'en') =>
    renderMessage(templateFor(event, locale), vars);

  it.each(['id', 'en'] as const)(
    'fills every token of the depot sales report order-service sends (%s)',
    (locale) => {
      const message = render(
        NotificationEvent.DEPOT_SALES_UPDATE,
        {
          slot: 'sore',
          depot: 'Depot Cikini',
          gallons: '12',
          orders: '2',
          revenue: 'Rp1.250.000',
          counterCash: 'Rp1.000.000',
          cod: 'Rp250.000',
        },
        locale,
      );
      for (const part of ['sore', 'Depot Cikini', '12', 'Rp1.250.000', 'Rp1.000.000', 'Rp250.000']) {
        expect(message).toContain(part);
      }
      expect(message).not.toContain('{{');
    },
  );

  it.each(['id', 'en'] as const)(
    'fills every token of the gallon-return reminder depot-service sends (%s)',
    (locale) => {
      const message = render(
        NotificationEvent.GALLON_RETURN_REMINDER,
        { name: 'Budi', depot: 'Cikini', gallons: '2', since: '12 Agu 2026' },
        locale,
      );
      for (const part of ['Budi', 'Cikini', '2', '12 Agu 2026']) expect(message).toContain(part);
      expect(message).not.toContain('{{');
    },
  );

  it.each(['id', 'en'] as const)(
    'fills every token of the review request order-service sends (%s)',
    (locale) => {
      const message = render(
        NotificationEvent.REVIEW_REQUEST,
        { name: 'Budi', orderNumber: 'HM-1234', orderId: 'ignored-by-the-copy' },
        locale,
      );
      expect(message).toContain('Budi');
      expect(message).toContain('HM-1234');
      expect(message).not.toContain('{{');
      // `orderId` rides along for the tap target only; it is not part of the copy.
      expect(message).not.toContain('ignored-by-the-copy');
    },
  );

  // Self-pickup ("ambil sendiri"): the same request goes to a customer who collected the order at
  // the depot, so it says the order is complete — not that it "arrived", which it never did.
  it.each([
    [
      'id',
      'Halo Budi, pesanan HM-1234 sudah selesai. Bagaimana kesannya? Beri penilaian sebentar — masukanmu membantu depot memperbaiki layanan ⭐',
    ],
    [
      'en',
      'Hi Budi, order HM-1234 is complete. How was it? Leave a quick rating — your feedback helps the depot improve ⭐',
    ],
  ] as const)('words the review request neutrally, for a pickup as well as a delivery (%s)', (locale, copy) => {
    const message = render(NotificationEvent.REVIEW_REQUEST, { name: 'Budi', orderNumber: 'HM-1234' }, locale);
    expect(message).toBe(copy);
    expect(message).not.toMatch(/sudah sampai|has arrived/);
  });

  it.each(['id', 'en'] as const)('fills every token of the tier-upgrade message order-service sends (%s)', (locale) => {
    const message = render(NotificationEvent.MEMBERSHIP_TIER_UPGRADED, { name: 'Budi', tier: 'Silver' }, locale);
    expect(message).toContain('Budi');
    expect(message).toContain('Silver');
    expect(message).not.toContain('{{');
  });

  it('sends the tier upgrade to the customer, not the ops feed', () => {
    expect(OPS_EVENTS).not.toContain(NotificationEvent.MEMBERSHIP_TIER_UPGRADED);
  });

  it('sends the review request to the customer, not the ops feed', () => {
    expect(OPS_EVENTS).not.toContain(NotificationEvent.REVIEW_REQUEST);
  });

  // A service message about something the customer holds on deposit reaches the customer's own
  // inbox — the ops feed is for staff.
  it('sends the gallon reminder to the customer, not the ops feed', () => {
    expect(OPS_EVENTS).not.toContain(NotificationEvent.GALLON_RETURN_REMINDER);
  });
});

describe('HR events (A2)', () => {
  const HR_EVENTS = [
    NotificationEvent.LEAVE_SUBMITTED,
    NotificationEvent.LEAVE_APPROVED,
    NotificationEvent.LEAVE_REJECTED,
    // OPS_EVENTS has no type guard — a new HR event compiles fine and then lands in a
    // customer's inbox instead of the ops feed. This list is the guard.
    NotificationEvent.LOAN_REQUEST_SUBMITTED,
    NotificationEvent.LOAN_REQUEST_APPROVED,
    NotificationEvent.LOAN_REQUEST_REJECTED,
    NotificationEvent.STAFF_BORROW_REQUESTED,
    NotificationEvent.STAFF_BORROW_APPROVED,
    NotificationEvent.STAFF_BORROW_REJECTED,
    NotificationEvent.EXPENSE_CLAIM_APPROVED,
    NotificationEvent.EXPENSE_CLAIM_REJECTED,
    NotificationEvent.HR_ANNOUNCEMENT,
  ];

  it('keeps an outcome for the one person it is addressed to', () => {
    for (const event of [
      NotificationEvent.STAFF_BORROW_APPROVED,
      NotificationEvent.STAFF_BORROW_REJECTED,
      NotificationEvent.EXPENSE_CLAIM_APPROVED,
      NotificationEvent.EXPENSE_CLAIM_REJECTED,
    ]) {
      expect(PERSONAL_OPS_EVENTS).toContain(event);
      expect(UNADDRESSED_DECISION_EVENTS).not.toContain(event);
    }
  });

  it('are staff-facing, so they sit in the ops feed', () => {
    for (const event of HR_EVENTS) expect(OPS_EVENTS).toContain(event);
  });

  it('renders a kasbon decision with every token filled, in both locales', () => {
    for (const locale of ['id', 'en'] as const) {
      const message = renderMessage(templateFor(NotificationEvent.LOAN_REQUEST_APPROVED, locale), {
        name: 'Budi',
        amount: '500000',
      });
      expect(message).toContain('Budi');
      expect(message).toContain('500000');
      expect(message).not.toMatch(/\{\{/);
    }
  });

  it('renders a leave decision with every token filled', () => {
    const message = renderMessage(templateFor(NotificationEvent.LEAVE_APPROVED), {
      name: 'Budi',
      type: 'ANNUAL',
      from: '01 Agu 2026',
      to: '03 Agu 2026',
    });
    expect(message).toContain('Budi');
    expect(message).toContain('ANNUAL');
    expect(message).toContain('01 Agu 2026');
    expect(message).not.toContain('{{');
  });

  it('renders a rejection with its reason', () => {
    const message = renderMessage(templateFor(NotificationEvent.LEAVE_REJECTED), {
      name: 'Budi',
      type: 'SICK',
      from: '01 Agu 2026',
      to: '01 Agu 2026',
      reason: 'Butuh surat dokter',
    });
    expect(message).toContain('Butuh surat dokter');
    expect(message).not.toContain('{{');
  });

  it('renders an announcement from title + body alone', () => {
    const message = renderMessage(templateFor(NotificationEvent.HR_ANNOUNCEMENT), {
      title: 'Libur Idul Adha',
      body: 'Depot tutup 17 Juni.',
    });
    expect(message).toContain('Libur Idul Adha');
    expect(message).toContain('Depot tutup 17 Juni.');
    expect(message).not.toContain('{{');
  });
});

/*
 * B4. delivery-service has been sending `DELIVERY_RESCHEDULED` since reschedule shipped,
 * and it was never a member of this enum — so `@IsEnum(NotificationEvent)` answered 400,
 * and the sending adapter's catch logged a warning and moved on. Every reschedule
 * notification, 100% of them, was lost between two services that both believed they had
 * done their part.
 *
 * B6. `ORDER_DRIVER_ASSIGNED` is the message the customer never got at the moment their
 * own right to cancel ended.
 */
describe('B4/B6 — the two events the emitters were already sending or owed', () => {
  it.each(['DELIVERY_RESCHEDULED', 'ORDER_DRIVER_ASSIGNED'])('%s is a member', (name) => {
    expect(Object.values(NotificationEvent)).toContain(name);
  });

  it.each(['DELIVERY_RESCHEDULED', 'ORDER_DRIVER_ASSIGNED'])('%s has copy', (name) => {
    const template = NOTIFICATION_TEMPLATES.id[name as NotificationEvent];
    expect(template).toBeTruthy();
    expect(template).not.toBe('{{message}}');
  });

  it('both are customer-facing, so neither belongs in the ops feed', () => {
    expect(OPS_EVENTS).not.toContain(NotificationEvent.DELIVERY_RESCHEDULED);
    expect(OPS_EVENTS).not.toContain(NotificationEvent.ORDER_DRIVER_ASSIGNED);
  });
});

/**
 * K5.3. Two tables, and the compiler already refuses a `Record` with a member missing — so
 * what is left to check is the part types cannot see: that the English copy says the same
 * thing with the same tokens. A translation that quietly drops `{{orderNumber}}` renders a
 * message about no order in particular.
 */
describe('K5.3 · the English table', () => {
  const tokens = (template: string) =>
    [...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();

  it.each(Object.values(NotificationEvent))(
    '%s carries the same tokens in both languages',
    (event) => {
      expect(tokens(templateFor(event, 'en'))).toEqual(tokens(templateFor(event, 'id')));
    },
  );

  it('is actually a different language, not a copy of the Indonesian one', () => {
    expect(templateFor(NotificationEvent.ORDER_RECEIVED, 'en')).not.toBe(
      templateFor(NotificationEvent.ORDER_RECEIVED, 'id'),
    );
  });

  // The locale crosses a service boundary as a plain string. Anything that is not a
  // language we hold must cost the reader their preference, never the message.
  it('falls back to Indonesian for a language it does not hold', () => {
    expect(templateFor(NotificationEvent.ORDER_RECEIVED, 'jv' as 'id')).toBe(
      templateFor(NotificationEvent.ORDER_RECEIVED, 'id'),
    );
  });
});

describe('ops events that must reach staff phones', () => {
  // DELIVERY_SLA_BREACHED is emitted by delivery-service with a depotId; without being in
  // OPS_EVENTS, notify() never fans it out to the depot's staff.
  it('includes the SLA breach alert', () => {
    expect(OPS_EVENTS).toContain(NotificationEvent.DELIVERY_SLA_BREACHED);
  });
});

describe('wave-1 events are routed where their recipient will see them', () => {
  const DEPOT = [
    NotificationEvent.DEPOT_ORDER_CANCELLED,
    NotificationEvent.DEPOT_PAYMENT_PROOF,
    NotificationEvent.DEPOT_PAYMENT_UNCONFIRMED,
  ];
  const PERSONAL = [
    NotificationEvent.COURIER_DELIVERY_ASSIGNED,
    NotificationEvent.COURIER_SHIFT_AUTO_CLOSED,
    NotificationEvent.APPROVAL_REQUESTED,
    NotificationEvent.SHIFT_REMINDER,
    NotificationEvent.PAYSLIP_READY,
    NotificationEvent.ATTENDANCE_LATE,
    NotificationEvent.HR_BANK_ACCOUNT_CHANGED,
  ];

  it.each([...DEPOT, ...PERSONAL])('%s is an ops event, never a customer-inbox row', (event) => {
    expect(OPS_EVENTS).toContain(event);
  });

  // Salary period and a person's own lateness must not be readable by the rest of the depot.
  it.each(PERSONAL)('%s is shown to its recipient only', (event) => {
    expect(PERSONAL_OPS_EVENTS).toContain(event);
  });

  it('a depot-wide alert is not personal', () => {
    for (const event of DEPOT) expect(PERSONAL_OPS_EVENTS).not.toContain(event);
  });
});

describe('COURIER_SHIFT_AUTO_CLOSED', () => {
  it.each(['id', 'en'] as const)('renders with no token left over (%s)', (locale) => {
    const message = renderMessage(
      templateFor(NotificationEvent.COURIER_SHIFT_AUTO_CLOSED, locale),
      { shiftId: 's-1' },
    );
    expect(message).not.toMatch(/\{\{/);
    expect(message).toContain(locale === 'id' ? 'setor uang tunai' : 'hand in your cash');
  });

  it('cannot be muted by the courier', () => {
    expect(STAFF_TOGGLE_FOR_EVENT[NotificationEvent.COURIER_SHIFT_AUTO_CLOSED]).toBeUndefined();
  });
});

// HR-6: the employee hears that their salary account changed, whoever changed it.
describe('HR_BANK_ACCOUNT_CHANGED', () => {
  const vars = { bank: 'BCA', account: '••••7890' };

  it.each(['id', 'en'] as const)('renders both fields with no token left over (%s)', (locale) => {
    const message = renderMessage(templateFor(NotificationEvent.HR_BANK_ACCOUNT_CHANGED, locale), vars);
    expect(message).not.toMatch(/\{\{/);
    expect(message).toContain('BCA');
    expect(message).toContain('••••7890');
    expect(message).toContain(locale === 'id' ? 'hubungi HR' : 'contact HR');
  });

  it('is shown to its employee only, and an employee cannot switch it off', () => {
    expect(OPS_EVENTS).toContain(NotificationEvent.HR_BANK_ACCOUNT_CHANGED);
    expect(PERSONAL_OPS_EVENTS).toContain(NotificationEvent.HR_BANK_ACCOUNT_CHANGED);
    expect(STAFF_TOGGLE_FOR_EVENT[NotificationEvent.HR_BANK_ACCOUNT_CHANGED]).toBeUndefined();
  });
});

describe('payment events', () => {
  const CUSTOMER = [
    NotificationEvent.PAYMENT_FAILED,
    NotificationEvent.PAYMENT_REMINDER,
    NotificationEvent.REFUND_PROCESSED,
  ];

  // OPS_EVENTS has no type guard: a customer event listed there would vanish from the
  // customer's inbox into the staff feed.
  it.each(CUSTOMER)('%s is a customer-inbox event, not an ops one', (event) => {
    expect(OPS_EVENTS).not.toContain(event);
  });

  it('renders the amount and order number into the copy', () => {
    const text = renderMessage(templateFor(NotificationEvent.REFUND_PROCESSED, 'id'), {
      name: 'Budi',
      orderNumber: 'HM-1',
      amount: 'Rp 50.000',
    });
    expect(text).toContain('Rp 50.000');
    expect(text).toContain('HM-1');
  });
});

describe('the staff switch for each depot alert', () => {
  it('only maps ops events (a customer event has no staff switch)', () => {
    for (const event of Object.keys(STAFF_TOGGLE_FOR_EVENT)) {
      expect(OPS_EVENTS).toContain(event);
    }
  });

  it('puts every alert on a switch a settings screen offers', () => {
    // admin-service's PUSH_TOGGLE_IDS: its DEPOT_EVENT_IDS ("courierFail" and the rest must match
    // it exactly) plus the /hq/profile switches "newFranchiseApp" (AI-5) and "morningSummary" (AI-9).
    const offered = [
      'newOrder',
      'lowStock',
      'courierFail',
      'approval',
      'dailySummary',
      'newFranchiseApp',
      'morningSummary',
      'aiAccessRequest',
      'salesWeekly',
      'aiAgent',
      'aiLead',
      'aiCs',
      'maintenanceDue',
      'visitFinding',
      'closingDigest',
    ];
    for (const toggle of Object.values(STAFF_TOGGLE_FOR_EVENT)) expect(offered).toContain(toggle);
  });

  it('leaves personal HR alerts without a switch, so they are always pushed', () => {
    for (const event of [NotificationEvent.PAYSLIP_READY, NotificationEvent.SHIFT_REMINDER, NotificationEvent.LEAVE_APPROVED]) {
      expect(STAFF_TOGGLE_FOR_EVENT[event]).toBeUndefined();
    }
  });
});

describe('the alerts supervisors and managers are woken by', () => {
  it('are depot alerts about something being wrong, never routine flow', () => {
    for (const event of OVERSEER_EVENTS) expect(OPS_EVENTS).toContain(event);
    for (const routine of [
      NotificationEvent.DEPOT_ORDER_INCOMING,
      NotificationEvent.DEPOT_ORDER_CANCELLED,
      NotificationEvent.DEPOT_PAYMENT_PROOF,
      NotificationEvent.DEPOT_SALES_UPDATE,
    ]) {
      expect(OVERSEER_EVENTS).not.toContain(routine);
    }
  });
});
