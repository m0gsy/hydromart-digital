// The single source of truth for Hydromart RBAC capabilities.
//
// One capability -> the roles that hold it. Consumed BOTH by the Nest guards
// (`@Roles(...CAPABILITIES.x)`) and by the web console (route gating + the
// "Peran & hak akses" matrix). Because both sides read this one map, a change to
// who-can-do-what is made in exactly one place and can never drift between the
// server it enforces on and the UI it shows.
//
// The server always remains authoritative — the web copy is imported from the same
// module, so it is the same values, not a hand-mirror.

/**
 * Account roles used for RBAC across Hydromart (mirrors PRD §26 / platform Role).
 *
 * The depot chain runs STAFF_DEPOT -> KEPALA_DEPOT -> ASSISTANT_SUPERVISOR ->
 * SUPERVISOR -> MANAGER -> DIREKTUR. The first two are locked to one depot; the
 * three middle ones oversee a resolved SET of depots (see @hydromart/platform
 * depot-scope); DIREKTUR and the office roles are network-wide. FRANCHISE_OWNER sits
 * beside the chain, not in it: its resolved set is the depots it owns.
 */
export type Role =
  | 'CUSTOMER'
  | 'STAFF_DEPOT'
  | 'KEPALA_DEPOT'
  | 'ASSISTANT_SUPERVISOR'
  | 'SUPERVISOR'
  | 'MANAGER'
  | 'DIREKTUR'
  | 'FRANCHISE_OWNER'
  | 'HEAD_OFFICE'
  | 'FINANCE'
  | 'HR'
  | 'MARKETING'
  | 'SUPER_ADMIN';

/**
 * Any login role: a built-in `Role` or a SUPER_ADMIN-defined custom role. Custom keys are
 * `C_` + a slug, so they can never collide with a built-in name. The compiled `CAPABILITIES`
 * map only ever names built-ins; a custom role holds a capability solely through an override.
 */
export type RoleKey = Role | `C_${string}`;

// ASSISTANT_SUPERVISOR and SUPERVISOR see MANY depots but hold deliberately WEAKER
// powers than MANAGER: mostly oversight reads, no approvals. They are not read-only, though:
// SUPERVISOR also writes incidents, disputes, targets and the cash book (`incidents`,
// `depotDisputes`, `depotTargets`, `depotFinance`). Widening or narrowing them is a runtime
// matrix edit, not a redeploy — these are only the seeded defaults.
//
// THE EXCEPTION, added knowingly: an ASSISTANT_SUPERVISOR decides what the people of their own
// company depots ask for: kasbon (`kasbonApprove`), and since 2027-01-01 (owner decision) leave
// (`leaveApprove`) and courier expense claims (`expenseApprove`). The services hold each decision
// to the depot's RECORDED assistant, so the capability alone opens no other depot.
export const CAPABILITIES = {
  // dashboard-service — executive dashboard.
  dashboard: [
    'HEAD_OFFICE',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'DIREKTUR',
    'SUPER_ADMIN',
  ],
  /*
   * dashboard-service — HD-11: how many items wait for the CALLER's decision in each queue they
   * decide (price overrides, refunds, courier expense claims and settlements, leave, kasbon,
   * franchise applications, depot approvals), for the AI web's Command Center.
   *
   * Every staff role, on purpose: the answer only ever names the queues the caller's own role
   * decides, counted within their own depots, so a role that decides nothing reads an empty
   * list. A narrower door would have to be kept in step with the nine deciding capabilities a
   * SUPER_ADMIN retunes at runtime. FRANCHISE_OWNER is out: an owner decides nothing in these
   * queues and the Command Center is a staff tool, so the door stays shut rather than answering
   * an empty list.
   */
  pendingApprovals: [
    'STAFF_DEPOT',
    'KEPALA_DEPOT',
    'ASSISTANT_SUPERVISOR',
    'SUPERVISOR',
    'MANAGER',
    'DIREKTUR',
    'HEAD_OFFICE',
    'FINANCE',
    'HR',
    'MARKETING',
    'SUPER_ADMIN',
  ],
  /*
   * dashboard-service — HD-6: the AI web's read API (`ai/read/v1`), the numbers behind its
   * answers. The same door as `pendingApprovals`, for the same reason: the answer is fenced by the
   * caller's OWN depot scope (a scoped role reads only its depots), then narrowed again by the
   * legal-entity matrix (HD-5, no grant = SUPER_ADMIN only), so a wide door does not widen what is
   * read. FRANCHISE_OWNER is out: the AI web is a staff tool and owners have no row in the
   * legal-entity matrix. NOT in CUSTOM_FORBIDDEN: it reads nothing past the depot scope and the matrix, which
   * bind a custom role exactly as they bind a built-in one. No phone, name or address leaves it.
   */
  aiRead: [
    'STAFF_DEPOT',
    'KEPALA_DEPOT',
    'ASSISTANT_SUPERVISOR',
    'SUPERVISOR',
    'MANAGER',
    'DIREKTUR',
    'HEAD_OFFICE',
    'FINANCE',
    'HR',
    'MARKETING',
    'SUPER_ADMIN',
  ],
  // order-service — staff order queue (cross-customer read).
  orderQueue: [
    'KEPALA_DEPOT',
    'MANAGER',
    'STAFF_DEPOT',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // order-service — READ the staff order list and one order (`GET orders/manage[/:id]`), and
  // nothing that moves an order. `orderQueue` also gates assign/move depot, so FINANCE gets
  // a read-only twin: it can issue a refund and reconcile payments, and could open neither
  // the order nor the payment-recon screen. Note the rows carry customer name, address and
  // phone — same exposure HEAD_OFFICE and DIREKTUR already have, scoped by `depotId` filter.
  orderManageRead: [
    'KEPALA_DEPOT',
    'MANAGER',
    'STAFF_DEPOT',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FINANCE',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // order-service — record a cash sale at the depot counter. Deliberately narrower than
  // orderQueue: a courier and head office never stand at the till.
  walkInSale: ['KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // depot-service — open and close a cashier's shift. Exactly the roles that may sell at
  // the counter: whoever takes the money is who counts the drawer for it.
  cashierShift: ['KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // depot-service — inventory: READ is broader than WRITE (no HEAD_OFFICE on write).
  inventoryRead: [
    'KEPALA_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  inventoryWrite: ['KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // order-service — daily water-meter reading. WRITE includes STAFF_DEPOT because the
  // person who reads the dial at opening and closing is the operator on shift, not the
  // depot head; inventoryWrite deliberately excludes them, so this cannot reuse it.
  meterWrite: ['STAFF_DEPOT', 'KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  meterRead: [
    'STAFF_DEPOT',
    'KEPALA_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // depot-service — retur galon + galon keluar: READ adds head-office + franchise oversight.
  returnsRead: [
    'KEPALA_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  returnsWrite: ['KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // crm-service — broadcast campaigns: READ adds HEAD_OFFICE for oversight.
  campaignRead: ['MARKETING', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  campaignWrite: ['MARKETING', 'SUPER_ADMIN'],
  // A depot blasting its OWN customers. Deliberately NOT campaignWrite: that one takes the
  // audience from the request body, so granting it to a depot role would let any depot
  // manager message every customer of every depot. This one only reaches POST
  // /campaigns/depot, whose segment is pinned to a depotId the DepotScopeGuard has already
  // checked against the caller's own depots.
  depotCampaign: ['KEPALA_DEPOT', 'MANAGER', 'MARKETING', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // promo-service — the promotions shown on the customer Home page. Declared here rather
  // than as a hand-written @Roles array on the controller (which is what it was until
  // 2026-08-14, the last one left): a console that reads one list of roles and a server
  // that enforces another is a disagreement nobody sees until a screen 403s.
  //
  // READ includes KEPALA_DEPOT because the depot operator's own shell carries a Promo tab,
  // and the server refused it — the tab was a door to a denial screen. Reading which
  // promotions are live is what an operator at the counter needs; authoring stays with
  // marketing and the depot manager.
  //
  // 2026-11-17 owner decision: the homepage banners are NETWORK content — every customer of
  // every depot sees them — so they are written by head-office marketing only. The depot
  // console no longer carries them at all (operator Promo tab and rail link removed with it),
  // which is why KEPALA_DEPOT and MANAGER left READ as well as WRITE.
  promotionRead: ['MARKETING', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  promotionWrite: ['MARKETING', 'SUPER_ADMIN'],
  // promo-service — voucher admin.
  voucherRead: ['MARKETING', 'MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  voucherWrite: ['MARKETING', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // promo-service — auto-apply promo rules (item 5 fase 1). Same authoring roles as the
  // Promotion banner (KEPALA_DEPOT included: a depot manager creates their own depot-scoped
  // promo rules directly, unlike Voucher which goes through VoucherRequest approval).
  promoRuleRead: ['KEPALA_DEPOT', 'MARKETING', 'MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  promoRuleWrite: ['KEPALA_DEPOT', 'MARKETING', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // depot-service — editing a depot (not opening, closing or reopening it) + dynamic pricing.
  depotAdmin: ['MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  /*
   * depot-service — OPEN a new depot, DEACTIVATE one and REOPEN it (`POST /depots`,
   * `DELETE /depots/:depotId`, `POST /depots/:depotId/reactivate`), and change who owns
   * it. Editing a depot stays `depotAdmin`.
   *
   * Owner decision 2026-10-15: standing up or closing a depot is a network decision, not a
   * depot manager's. The screens already said so ("lewat head office") while the server let
   * a MANAGER do both, and the franchise-application flow ended in "Setujui & provision"
   * for HEAD_OFFICE/DIREKTUR — who held the approval but not the create, so the approval was
   * written and the provisioning POST then answered 403.
   *
   * A subset of `depotDirectory` on purpose: whoever may create a depot must be able to read
   * the directory it lands in (pinned in capabilities.spec.ts).
   */
  depotLifecycle: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  /*
   * depot-service + hr-service (HD-5) — the legal entities (Indowater, Kelola, each franchise
   * partner) and which one each depot and employee belongs to, by date. Owner decision
   * 2026-11-22: head office enters them on /hq/legal-entities, nothing is seeded. The same
   * roles as `depotLifecycle`, because it is a network decision like opening a depot.
   */
  legalEntityAdmin: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  /*
   * depot-service (HD-16, owner decision D22) — the fixed costs of each depot per month and per
   * category (rent, electricity, depreciation, employer BPJS, ...), entered by spreadsheet import
   * and read on /hq/depot-costs. One capability for read and write: the figures include the
   * employer's share of BPJS, so a depot manager or franchise owner does not see the sheet.
   */
  depotCostAdmin: ['FINANCE', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  /*
   * depot-service (HD-5) — the role x legal entity matrix: which roles may read which entity's
   * data in the AI web and the AI read API (HD-6). Owner decision 2026-11-22: it limits ONLY
   * those two; nothing in hydromart-digital reads it, so every permission and depot scope here
   * stays as it is. Superuser by default, like the capability matrix: it decides who sees which
   * company's data, so a custom role may not hold it (CUSTOM_FORBIDDEN). The matrix sits on
   * /hq/legal-entities, so a role given this on /hq/access needs `legalEntityAdmin` too to open it.
   */
  legalEntityAiAccess: ['SUPER_ADMIN'],
  // dashboard-service franchise view + payout-service (FRANCHISE_OWNER-only).
  franchise: ['FRANCHISE_OWNER'],
  payout: ['FRANCHISE_OWNER'],
  // auth-service — staff & roles directory. NOT granted to DIREKTUR: minting accounts
  // stays with head office and the superuser.
  staffAdmin: ['HEAD_OFFICE', 'SUPER_ADMIN'],
  // Deleting a staff account: anonymises the identity across services and cannot be undone.
  // Deliberately NOT staffAdmin — head office holds that, and inviting somebody by mistake
  // is a click away from being fixed while deleting them is not.
  staffDelete: ['SUPER_ADMIN'],
  // depot-service — declaring a depot's day counted. The depot's own leadership closes it,
  // because they are the ones who counted the drawer.
  dailyClose: ['KEPALA_DEPOT', 'MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // Reopening is head office only: a depot that can reopen its own books can rewrite a
  // total it already signed off.
  dailyCloseReopen: ['HEAD_OFFICE', 'SUPER_ADMIN'],
  // depot-service — the supervision hierarchy (which depot belongs to which assistant
  // supervisor, who reports to whom, direct depot grants). Superuser only by decision:
  // this map is what every multi-depot scope resolves from.
  hierarchyAdmin: ['SUPER_ADMIN'],
  // auth-service — active-driver roster for dispatch (courier assignment).
  driverRoster: ['KEPALA_DEPOT', 'MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // auth-service — READ the courier list (`GET auth/drivers`) only. `driverRoster` is also
  // the roster WRITE gate (roles.ts `canManageRoster`), so FINANCE gets a separate read:
  // settlements and payment screens print a courier's name, not "#abc12345".
  // SUPERVISOR and ASSISTANT_SUPERVISOR (owner decision 2026-10-20): they hold `tracking`, so they
  // assign couriers, and could not pick one without the list. auth-service narrows them to their
  // own depots exactly as it narrows a MANAGER (`resolveScopedDepot`).
  driverRosterRead: [
    'KEPALA_DEPOT',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'MANAGER',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FINANCE',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // crm-service — operational notification feed.
  opsNotif: [
    'KEPALA_DEPOT',
    // O6: depot staff could not open the ops feed AT ALL, while the settings screen has
    // offered them a "new order arrived (depot)" toggle — defaulted on — for months. The
    // feed is now depot-scoped, so admitting them shows them their own depot and nothing
    // else; before that filter this line would have shown every depot to everyone.
    'STAFF_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // delivery-service — dispatch (live tracking + courier assignment: create/release/cancel a
  // delivery). Depot-floor and oversight roles only — HEAD_OFFICE and DIREKTUR read the same
  // data through `trackingRead` below, not this one, so widening the roster's READ never
  // hands the network office the power to create or cancel a delivery.
  tracking: ['KEPALA_DEPOT', 'MANAGER', 'SUPERVISOR', 'ASSISTANT_SUPERVISOR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  /*
   * delivery-service — read-only half of `tracking`: the active-deliveries list and the
   * on-shift roster (`GET /deliveries`, `GET /shifts`), for `/hq/roster`.
   *
   * HEAD_OFFICE and DIREKTUR open that screen to check who is working right now, and both
   * calls 403'd for them — `tracking` never named them, on purpose, because it also gates
   * assigning and cancelling a delivery, which is a depot-floor decision. A second
   * capability, method-level-overriding `tracking` on just the two GET routes, is what lets
   * the network office read the roster without picking up the write power that guards the
   * rest of the controller.
   */
  trackingRead: [
    'KEPALA_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // forecast-service — planning queries.
  forecast: [
    'KEPALA_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'SUPER_ADMIN',
    'FRANCHISE_OWNER',
  ],
  // forecast-service — churn (marketing-led re-engagement).
  churn: ['MARKETING', 'MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // payment-service — settle a payment (confirm cash/transfer/QRIS received). Mirrors
  // the settlement roles; STAFF_DEPOT can confirm cash-on-delivery, FINANCE for the office.
  paymentSettle: ['KEPALA_DEPOT', 'MANAGER', 'STAFF_DEPOT', 'FINANCE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  /*
   * J9 — payment-service — READ an order's payments. Reading is not settling, and gating
   * the read on `paymentSettle` handed SUPERVISOR and ASSISTANT_SUPERVISOR an order queue
   * whose payment panel 403'd on every order: `orderQueue` admits them to the screen,
   * `paymentSettle` deliberately does not admit them to the money. delivery-service hit
   * the same wall from the other side and routed around it with an internal key — the
   * comment on `internal/for-order` says so in as many words.
   *
   * Split rather than widened, the same shape as `depotBroadcastRead`: whoever may settle
   * may read, the roles that already see the order may read, and nobody gains the power to
   * settle by being able to look. DIREKTUR and HEAD_OFFICE are here for the same reason
   * `depotFinance` carries them — they read money, they do not move it. HEAD_OFFICE was
   * missing until the /hq order-detail and invoice-template screens (built for them) were
   * found 403'ing on this exact read.
   */
  paymentRead: [
    'KEPALA_DEPOT',
    'MANAGER',
    'STAFF_DEPOT',
    'FINANCE',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // payout-service — a courier reads their own earnings ledger and files their own
  // expense claims. Scoped to self by the controller, never cross-courier.
  courierPayout: ['STAFF_DEPOT'],
  // delivery-service — the depot cashier verifies a courier's end-of-shift COD deposit
  // and decides whether a shortfall is charged to the courier.
  courierSettle: ['KEPALA_DEPOT', 'MANAGER', 'FINANCE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  /*
   * O7 — delivery-service, the OTHER side of the same money: who may DEPOSIT a shift's COD
   * cash. It was a hard `@Roles(STAFF_DEPOT)`, so unlike the verifying side above it could
   * not be changed from the roles screen at all: the two halves of one flow were governed
   * in two different places, and only one of them was administrable.
   *
   * The list starts as exactly what the hard guard allowed, so nothing changes on the day
   * this ships. What changes is that it CAN change — a depot that wants its head to be able
   * to deposit on behalf of a courier who has gone home is now a row, not a release.
   */
  courierDeposit: ['STAFF_DEPOT'],
  // payout-service — decide a courier expense claim above the auto-approve threshold. Which holder
  // decides depends on the depot (ExpenseClaimService.assertDecidesHere): a franchise depot's owner,
  // a company depot's assistant supervisor, and head office only where a depot has neither.
  expenseApprove: ['ASSISTANT_SUPERVISOR', 'MANAGER', 'FINANCE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // crm-service — depot -> courier in-app announcements (not customer campaigns).
  depotBroadcast: ['KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // Reading that list is a wider circle than posting to it. The route is the courier's
  // inbox, so it was `@Roles(STAFF_DEPOT)` — which meant the depot operator could POST a
  // broadcast and then not see it, on the very screen they posted it from. Split rather
  // than widened: whoever may post may read, couriers keep their inbox, and nobody gains
  // the power to post by being able to read.
  depotBroadcastRead: ['STAFF_DEPOT', 'KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // depot-service — a courier records empties taken back at the customer's door.
  // Narrower than returnsWrite: the refund amount is derived server-side from the
  // depot's deposit rate, never supplied by the courier.
  courierReturn: ['STAFF_DEPOT'],
  // crm-service — depot-scoped customer directory (CRM read: profiles, deposit
  // ledger, order history). Depot staff see their own depot's customers.
  // HR reads it too (read-only Pelanggan tab in the HR console) — the same directory,
  // never a second copy of customer data inside hr-service.
  depotCrm: [
    'KEPALA_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'HR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // Writing that directory (bulk import) stays with depot staff — HR only reads it.
  depotCrmWrite: ['KEPALA_DEPOT', 'MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // customer-service — reseller/agen registry. Split read from write so the HR console
  // can show the roster without gaining the power to change discounts.
  resellerView: ['MANAGER', 'SUPERVISOR', 'HEAD_OFFICE', 'DIREKTUR', 'HR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  resellerAdmin: ['MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // order-service — bulk-import a depot's pre-Hydromart sales history (items 3/11, 2026
  // evaluation list). Same tier as resellerAdmin: depot manager or above, never a line staffer.
  // Owner decision 2026-11-20: a franchise owner imports the history of the depots THEY OWN
  // (order-service checks the depot's recorded owners; this role is network-wide to the scope
  // guard). The import never feeds franchise revenue or payout: it is a separate ledger.
  salesImportAdmin: ['MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN', 'FRANCHISE_OWNER'],
  // depot-service — operational incidents inbox (courier/vehicle/complaint reports)
  // and follow-up. Operators log & triage, managers resolve.
  incidents: ['KEPALA_DEPOT', 'MANAGER', 'SUPERVISOR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // auth-service — depot-scoped audit trail read (who did what at this depot).
  auditRead: [
    'KEPALA_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // procurement-service — purchase orders + supplier directory (goods-in -> RECEIPT).
  // Manager-exclusive depot power (like depotAdmin).
  procurement: ['MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // depot-service — the manager approval queue: opname-variance, deposit-refund and
  // COD-settlement-variance decisions that exceed the depot's auto-pass thresholds.
  approvals: ['MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  /*
   * depot-service — raise the bar an approval item has to clear before a human sees it.
   *
   * CA-2-20, owner decision D7 (2 September 2026): the auto-pass threshold may be changed
   * ONLY by SUPER_ADMIN/HEAD_OFFICE. It was an ordinary per-depot setting, so it rode on
   * `depotAdmin` — the same MANAGER who decides the queue could raise their own depot's
   * threshold until nothing reached it, and then approve what little did. One person
   * holding all three of raise, submit and decide is the whole of that card.
   *
   * DIREKTUR is deliberately absent, exactly as on `pdpRequests`: this is the dial that
   * decides how much money moves unreviewed.
   */
  approvalThresholdWrite: ['HEAD_OFFICE', 'SUPER_ADMIN'],
  // dashboard/order/payout roll-up — depot P&L, cashbook, payment reconciliation,
  // courier commission runs, monthly ops review. Depot manager + the office finance team.
  depotFinance: ['MANAGER', 'SUPERVISOR', 'FINANCE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // depot-service — team & culture ops, split per-feature (was one `depotTeam` cap)
  // so each page can carry its own roles. Shift-floor ops (huddle/handover/maintenance)
  // include the operator who runs the daily shift; pricing/B2B & targets stay
  // manager-led. Each decoupled from the shared caps it used to borrow
  // (depotAdmin/depotCrm/dashboard) so widening one never leaks into depot CRUD,
  // the customer directory, or the exec dashboard.
  depotHuddle: ['KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  depotHandover: ['KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  depotMaintenance: ['KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  depotTargets: ['HEAD_OFFICE', 'MANAGER', 'SUPERVISOR', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  depotWholesale: ['MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  depotSubscriptions: ['MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  depotDisputes: [
    'KEPALA_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // hr-service (HRIS Lite). Manage employees, face enrollment, attendance edits, and the
  // SalaryConfiguration tunables. HR desk + head office; SUPER_ADMIN always.
  hrAdmin: ['HR', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  /*
   * hr-service (HD-16, SOP). Write: create a SOP, publish a new version, upload its PDF. Head
   * office and directors; the HR desk reads but does not author (owner decision 2026-11-26).
   * Not in CUSTOM_FORBIDDEN: an ordinary capability with no depot fence, same family as hrAdmin.
   */
  sopManage: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  /*
   * hr-service (HD-16) - read the SOP list, a SOP's version history and who has not yet read a
   * version. HR is added to the writers because the unread list is what HR chases.
   */
  sopRead: ['HR', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  // hr-service - plan or cancel a dated cross-depot assignment (lend an employee to another
  // depot, or schedule a permanent move). HR and head office ONLY, and deliberately not
  // depot-scoped: a depot manager holding this could pull another depot's staff. A manager
  // who wants to borrow someone asks HR instead.
  employeeAssign: ['HR', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  // hr-service - ASK to borrow an employee for a depot of one's own. Only a proposal: it claims
  // no days and moves nobody until an `employeeAssign` holder approves it.
  // Owner decision 2026-10-10: MANAGER and SUPERVISOR (the one who sees many depots and knows
  // which one is short). Not ASSISTANT_SUPERVISOR, not KEPALA_DEPOT.
  employeeAssignRequest: ['MANAGER', 'SUPERVISOR'],
  // hr-service — generate/approve/pay payroll. HR desk + the office finance team.
  hrPayroll: ['HR', 'FINANCE', 'SUPER_ADMIN'],
  /*
   * READ pay figures: payroll runs and slips, the payroll export, allowance lines, an
   * employee's rate, and every payroll total or net profit in a P&L or depot report.
   *
   * Owner decision 2026-11-19. Wider than `hrPayroll`, which writes: head office, direksi and
   * the area manager read the money they are accountable for, and a franchise owner reads the
   * P&L of the depots they own. NOT SUPERVISOR, ASSISTANT_SUPERVISOR or KEPALA_DEPOT: they open
   * HR for attendance, leave and the roster, and in a depot of three or four people a payroll
   * total is each person's pay — net profit gives it away by subtraction.
   */
  payrollRead: ['HR', 'FINANCE', 'SUPER_ADMIN', 'HEAD_OFFICE', 'DIREKTUR', 'MANAGER', 'FRANCHISE_OWNER'],
  // hr-service — stage 1 of a leave application. The depot manager decides for their own
  // depot (DepotScopeGuard enforces that); HR holds it too so a depot without a manager is
  // not stuck, and stage 2 stays hrAdmin either way. At a company depot with an assistant
  // supervisor recorded, that assistant's one answer is the whole decision (owner, 2027-01-01).
  leaveApprove: ['ASSISTANT_SUPERVISOR', 'MANAGER', 'HR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  /*
   * hr-service — decide a kasbon somebody raised for themselves (K1/K2).
   *
   * ASSISTANT_SUPERVISOR is here on purpose, and it is the FIRST money decision they hold:
   * the header above says "oversight reads, no writes, no money, no approvals", and that
   * sentence is now one exception out of date. The exception is deliberate — the assistant
   * supervisor is the person who actually knows the depot's staff, and routing every
   * kasbon through a manager who has never met them is how an approval queue becomes a
   * rubber stamp.
   *
   * MANAGER holds it for the escalation in K2: a depot with no assistant recorded is in
   * nobody's derived scope, so only a direct grant reaches it — and without MANAGER here
   * that request could never be answered by anyone.
   *
   * `@Roles` cannot express this: `check-roles-policy.mjs` allows only four fixed single
   * roles, so the controller carries `@Can('kasbonApprove')`.
   */
  kasbonApprove: ['ASSISTANT_SUPERVISOR', 'MANAGER', 'HR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // hr-service — a franchise owner reads the attendance of the people at THEIR OWN depots: the
  // log, the face frame behind a punch, and the summary. Its own capability, not `hrView`, because
  // hr-service scopes `hrView` reads by depot ROLE: an owner holding it would read every depot's
  // attendance and face photos. These routes resolve the owner's depots from `Depot.ownerId` (the
  // depot-service source of truth) and refuse any depot outside that set. Read-only: nothing here
  // can approve, adjust or enter a punch.
  hrViewOwn: ['FRANCHISE_OWNER'],
  // hr-service — read HR dashboards & reports. Adds finance oversight and lets a depot
  // manager see their own depot (DepotScopeGuard keeps it to their depot).
  hrView: [
    'HR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FINANCE',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // loyalty-service (M14-03) — hand a redeemed reward over and close its cancellation
  // window. The operator at the counter does the handing over, so they hold it; MARKETING
  // owns the reward catalogue and can correct a mis-stamped row.
  rewardHandover: ['KEPALA_DEPOT', 'MANAGER', 'MARKETING', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // auth-service (UU PDP tahap 1, item 13) — decide data-subject export/deletion
  // requests. Head office only: a depot must never be able to erase a customer, and an
  // approval here is irreversible. NOT granted to DIREKTUR for the same reason.
  pdpRequests: ['HEAD_OFFICE', 'SUPER_ADMIN'],

  // --- Decisions that used to carry a hand-written role array on the controller. ---
  // They were invisible to this map, so the console showed one thing and the server
  // enforced another, and a super admin could not retune them at all. Same powers,
  // now declared here like everything else.

  // depot-service — HQ decides a depot's proposed price change.
  priceOverrideDecide: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  // depot-service — review/approve/reject a franchise application + its documents.
  // crm-service (AI-5): also who is told a new one arrived (feed row and push).
  franchiseApplications: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  /*
   * crm-service (AI-5) — raise the "new franchise application" notification
   * (POST notifications/external/franchise-application-submitted). Held by the n8n machine
   * account through its token's `scopes`, the only way that route admits a caller; no human
   * role needs it, and SUPER_ADMIN holds every capability anyway. Who is TOLD is
   * `franchiseApplications` above. In CUSTOM_FORBIDDEN: it writes into head office's feed and
   * wakes their phones, network-wide, so no custom role or per-depot grant may hold it.
   */
  franchiseApplicationNotify: ['SUPER_ADMIN'],
  /*
   * crm-service (AI-9) — trigger the Direksi morning summary
   * (POST notifications/external/morning-summary). Held by the n8n machine account through its
   * token's `scopes`, like franchiseApplicationNotify, and for the same reason in CUSTOM_FORBIDDEN:
   * it fans a notification out to every recipient, network-wide. n8n only triggers; the counts
   * are hydromart's own and never pass through it.
   */
  morningSummaryNotify: ['SUPER_ADMIN'],
  /*
   * crm-service (AI-7c) — raise "someone asks for AI web access"
   * (POST notifications/external/ai-access-requested). Held by the n8n machine account through
   * its token's `scopes`; same reasoning as the two above, so also in CUSTOM_FORBIDDEN. Who is
   * TOLD is whoever holds `legalEntityAiAccess`; n8n passes ids only, the text is hydromart's.
   */
  aiAccessRequestNotify: ['SUPER_ADMIN'],
  // --- HD-18 block (n8n machine routes: order status per WhatsApp number, customer reminders) ---
  /*
   * order-service (HD-18) — "where is my order" for one WhatsApp number
   * (POST machine/orders/by-phone). Held by the n8n machine account through its token's `scopes`.
   * It reads a customer's orders by phone, so no human role and no custom role holds it.
   */
  orderStatusByPhone: ['SUPER_ADMIN'],
  /*
   * order-service (WhatsApp ordering, plan v3) — catalog, quote, place and cancel an order for one
   * WhatsApp number (POST machine/orders/wa/catalog|quote, machine/orders/wa,
   * machine/orders/wa/cancel). Held by the n8n machine account through its token's `scopes`, never
   * by the AI web's own account. It creates and cancels orders on a customer's behalf, so no custom
   * role holds it (CUSTOM_FORBIDDEN) and no human role beyond SUPER_ADMIN, who holds every capability.
   */
  orderViaWhatsApp: ['SUPER_ADMIN'],
  /*
   * crm-service (HD-18) — trigger one kind of customer reminder
   * (POST notifications/external/customer-reminders). n8n only says "now"; who is reminded and
   * of what is hydromart's own. It fans notifications out to customers network-wide, so it is
   * machine-only and in CUSTOM_FORBIDDEN, like morningSummaryNotify.
   */
  customerReminderNotify: ['SUPER_ADMIN'],
  // --- end HD-18 block ---
  /*
   * crm-service (HD-15) - the daily "maintenance due" sweep
   * (POST notifications/external/maintenance-due). Held by the n8n machine account through its
   * token's `scopes`; same reasoning as the three above, so also in CUSTOM_FORBIDDEN. n8n only
   * says "now"; which items are due and who is told is hydromart's.
   */
  maintenanceDueNotify: ['SUPER_ADMIN'],
  /*
   * depot-service (HD-14) - quality hold: a depot stops selling (online, counter, campaigns,
   * promos) until a PASS lab test is recorded and head office ends it. START: the depot's Kepala
   * (own depot, fenced by the DepotScopeGuard), HQ Operasional or the owner account. END is the
   * riskier act, so head office only. `depotCompliance` records the lab tests and permits the
   * end rests on. `complianceDueNotify` is the n8n machine account's daily permit/lab sweep
   * (POST notifications/external/compliance-due), same reasoning as maintenanceDueNotify.
   */
  depotQualityHoldStart: ['KEPALA_DEPOT', 'HEAD_OFFICE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  depotQualityHoldEnd: ['HEAD_OFFICE', 'SUPER_ADMIN'],
  depotCompliance: ['KEPALA_DEPOT', 'HEAD_OFFICE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // HD-14: the "tertahan" list: accepted orders a hold holds back (own depot for a Kepala). Reading it is its
  // own right; cancelling one stays the ordinary staff status path (orderFulfilment). Grantable to a custom role.
  qualityHoldOrders: ['KEPALA_DEPOT', 'HEAD_OFFICE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  complianceDueNotify: ['SUPER_ADMIN'],
  // HD-14: tell staff a quality hold began or ended (POST notifications/external/quality-hold), the n8n machine account's, same reasoning.
  qualityHoldNotify: ['SUPER_ADMIN'],
  /*
   * crm-service (AI-26) - tell the people who read a legal entity's calon mitra CRM that the
   * weekly Sales report is ready (POST notifications/external/sales-weekly-ready). Held by the n8n
   * machine account through its token's scopes; ids only, hydromart picks the recipients and writes
   * the text, so also in CUSTOM_FORBIDDEN like maintenanceDueNotify.
   */
  salesReportNotify: ['SUPER_ADMIN'],
  /*
   * crm-service (AI-14) - tell the Sales team that a calon mitra filled the public form on the AI
   * web, or that the lead waited past its SLA (POST notifications/external/ai-lead-notice). Held by
   * the n8n machine account through its token's scopes; ids and place names only, hydromart picks
   * the recipients and writes the text, so also in CUSTOM_FORBIDDEN like salesReportNotify.
   */
  aiLeadNotify: ['SUPER_ADMIN'],
  /*
   * depot-service + crm-service (AI-29/AI-31) - the "Tim AI" screen of the AI web (its agents).
   * Owner decision 26 Nov 2026: Direksi and SUPER_ADMIN switch agents on, change caps and approve
   * playbooks (aiTeamManage); an agent's boss role and head office may only STOP (aiTeamStop); an
   * agent locked by its boss is switched on again only by that boss or Direksi (the agent -> boss
   * map is the AI web's). aiTeamRead opens the screen. GET depot ai/team/access answers all three.
   */
  aiTeamRead: ['DIREKTUR', 'HEAD_OFFICE', 'FINANCE', 'MARKETING', 'SUPER_ADMIN'],
  aiTeamManage: ['DIREKTUR', 'SUPER_ADMIN'],
  aiTeamStop: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  /*
   * crm-service (AI-31) - tell people an AI agent flagged something, reached its cap or was stopped
   * (POST notifications/external/ai-agent-notice). Held by the n8n machine account through its
   * token's scopes; ids and a kind only, hydromart writes the text. Also in CUSTOM_FORBIDDEN.
   */
  aiAgentNotify: ['SUPER_ADMIN'],
  /*
   * depot-service + crm-service (AI-11) - the CS inbox of the AI web (WhatsApp number 2). There is no
   * customer-service role: head office holds all three, Direksi reads and manages, and the owner grants a
   * custom CS role what it needs (all three are ordinary caps; the CS lead is a custom role with
   * aiCsManage). read opens the list and threads; reply claims and sends and is told of handoffs and slow chats;
   * manage takes over, closes any, edits caps and pauses, and is told of escalations.
   * GET depot ai/cs/access answers all three.
   */
  aiCsRead: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  aiCsReply: ['HEAD_OFFICE', 'SUPER_ADMIN'],
  aiCsManage: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  /*
   * crm-service (AI-11) - tell the CS staff that a chat was handed to them or waits too long
   * (POST notifications/external/ai-cs-notice). Held by the AI web / n8n machine account through its
   * token's scopes; ids and a kind only, hydromart picks the recipients and writes the text. Also in
   * CUSTOM_FORBIDDEN.
   */
  aiCsNotify: ['SUPER_ADMIN'],
  /*
   * crm-service (HD-12/HD-13) - WhatsApp number 1. waOptInIssue: the cashier makes the QR code a walk-in
   * customer scans to opt in (own depot, fenced by the DepotScopeGuard). waCostRead opens /hq/whatsapp and
   * is who is told when a monthly cap is near; waManage edits caps and rates, the template states and the
   * kill switch. waOptOutSync is the AI web machine account's (pull and push of the STOP list); only the
   * machine holds it, so also in CUSTOM_FORBIDDEN.
   */
  waOptInIssue: ['KEPALA_DEPOT', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  waCostRead: ['FINANCE', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  waManage: ['DIREKTUR', 'SUPER_ADMIN'],
  waOptOutSync: ['SUPER_ADMIN'],
  /*
   * dashboard-service (AI-31, widened by the owner on 29 Dec 2026) - read a fixed list of metrics of the
   * AI read API across EVERY depot, on a schedule with nobody signed in: cash and sales, stock lines, lab
   * tests, quality holds, permits, supervisor visits and the attendance of a closed month (counts and a
   * rate, no names, no pay). The list is AI_AGENT_METRICS in dashboard-service. Held only by the AI web's
   * own machine account (AIWEB_APP_MACHINE_*, scripts/aiweb-secrets.sh) through its token's scopes,
   * read-only, and its only scope. Also in CUSTOM_FORBIDDEN.
   */
  aiReadAgent: ['SUPER_ADMIN'],
  /*
   * payout-service (HD-23) - the monthly royalty bill per franchisee legal entity. Read: the
   * list and each bill's lines. Approve = send: Finance clicks once, the bill goes to the
   * depot owners; also in CUSTOM_FORBIDDEN, a network-wide money write with no depot fence.
   * Generate: the n8n machine account's trigger (POST payouts/external/partner-bills/generate);
   * Finance's own "Buat draf" button is the same service method, so it takes the staff route
   * under partnerBillApprove, and the machine capability stays machine-only.
   */
  partnerBillRead: ['FINANCE', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  partnerBillApprove: ['FINANCE', 'SUPER_ADMIN'],
  partnerBillGenerate: ['SUPER_ADMIN'],
  /* HD-25: the AI web's machine read of sent, unpaid bills (GET external/partner-bills/open). Machine-only. */
  partnerBillRemind: ['SUPER_ADMIN'],
  /*
   * depot-service (HD-15B) - write the checklist templates a supervisor visit starts from. Head
   * office and directors only; the network has one template list. Not in CUSTOM_FORBIDDEN: an
   * ordinary capability with no depot fence.
   */
  visitTemplateManage: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  /*
   * depot-service (HD-15B) - conduct a depot visit: read the active templates, and (PR-4) check in,
   * answer the checklist and record findings. Assistant supervisors and supervisors; a manager
   * does not visit (owner default, the matrix is editable).
   */
  visitConduct: ['ASSISTANT_SUPERVISOR', 'SUPERVISOR', 'SUPER_ADMIN'],
  // depot-service (HD-21) - the CRM for prospective partners ("calon mitra") lives in the AI web.
  // prospectRead: enter it at all; holding only this shows aggregates, no names or phones.
  // Sales and Sales Lead are CUSTOM roles the owner grants these by matrix override (D12).
  prospectRead: ['MARKETING', 'DIREKTUR', 'HEAD_OFFICE', 'SUPER_ADMIN'],
  // HD-21 - full CRM: phone numbers, every write, and drafting a depot from a prospect.
  prospectCrm: ['MARKETING', 'SUPER_ADMIN'],
  // HD-21 - Hot/Warm thresholds and the legacy-application import. The owner grants it to Sales Lead.
  prospectSettings: ['SUPER_ADMIN'],
  /*
   * customer-service (AREA-1) - B2B prospects: BUSINESSES a depot could sell gallons to. Not the
   * calon-mitra caps above (those are franchise applicants). All six are grantable to a custom role
   * (Sales Depot = LOCKED scope + b2bProspectWork only); only reassign is in CUSTOM_FORBIDDEN.
   * Read: list (no phone), coverage, the opportunity map (network roles only).
   */
  b2bProspectRead: ['KEPALA_DEPOT', 'MARKETING', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // Work: open one prospect with its phone; log status, visit, do-not-contact, convert.
  b2bProspectWork: ['KEPALA_DEPOT', 'MARKETING', 'HEAD_OFFICE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // Manage: field find, assign, reopen LOST; sees every prospect in depot scope, not only assigned.
  b2bProspectManage: ['KEPALA_DEPOT', 'MARKETING', 'HEAD_OFFICE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // Import: bulk import, the monthly owner recompute, the batch cost.
  b2bProspectImport: ['MARKETING', 'HEAD_OFFICE', 'SUPER_ADMIN'],
  // Export: rows out of the system (always audited, fail-closed).
  b2bProspectExport: ['KEPALA_DEPOT', 'MARKETING', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  // Reassign: HQ arbitrates which depot owns a prospect (Area-D4); Marketing imports but does not reassign.
  b2bProspectReassign: ['HEAD_OFFICE', 'SUPER_ADMIN'],
  /*
   * depot-service (HD-15B PR-4) - read visits and findings: the per-depot supervisor view, a
   * visit's detail with its photo links. Depot-scoped like every depot read (a Kepala sees only
   * their own depot, a supervisor the depots they oversee, head office all).
   */
  visitRead: [
    'KEPALA_DEPOT',
    'ASSISTANT_SUPERVISOR',
    'SUPERVISOR',
    'MANAGER',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  /*
   * depot-service (HD-15B PR-4) - mark a finding's follow-up done, with a note. The depot's Kepala
   * and the supervisors/manager over it; head office reads but does not close findings.
   */
  visitFollowUp: ['KEPALA_DEPOT', 'ASSISTANT_SUPERVISOR', 'SUPERVISOR', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // promo-service — RETIRED: the voucher-request flow was removed, nothing enforces this any more.
  // Kept only so a stored matrix row naming it still validates.
  voucherRequestDecide: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  // admin-service — review, block or clear a fraud flag.
  fraudReview: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  /*
   * The franchise owner's own decisions (owner, 2026-12-29: a franchise owner runs their own depot,
   * with no HR or head-office approval). Read ONLY for FRANCHISE_OWNER, through `@OwnerCan` on a
   * route and `ownerCan` inside a service, and always beside a check that the depot is one they own.
   * Rows of their own rather than the owner's name added to the lists around them, for two reasons:
   * those lists carry production overrides, and a depot the owner runs is not a power over the network.
   * What stays with PT: the commission rate, paying out a balance, and who owns a depot.
   *
   * ownerMoney: refunds, courier pay, any expense claim, their own variances and the bar under which
   *   one passes by itself, reopening a day or month, fixed costs, their own tax settings.
   * ownerPrice: any price, effective at once.
   * ownerDepot: close the depot and open it again, its own products, banners and rewards, and end a
   *   quality hold (a recorded PASS retest is still required).
   * ownerStaff: the people of the depot, as the HR desk runs them elsewhere: their records, logins
   *   (depot staff and heads of depot only, see OWNER_GRANTABLE_ROLES), attendance, shifts, holidays,
   *   leave to the last stage, bonuses, deductions, and signing a payslip the owner generated.
   */
  ownerMoney: ['FRANCHISE_OWNER', 'SUPER_ADMIN'],
  ownerPrice: ['FRANCHISE_OWNER', 'SUPER_ADMIN'],
  ownerDepot: ['FRANCHISE_OWNER', 'SUPER_ADMIN'],
  ownerStaff: ['FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // payment-service — START a refund. Wider than deciding one: a depot manager may
  // raise it, only finance signs it off.
  refundIssue: ['FINANCE', 'MANAGER', 'SUPER_ADMIN'],
  // payment-service — decide a refund parked above the auto-refund threshold. Kept
  // apart from refundIssue on purpose: whoever asks must not be whoever approves.
  refundQueue: ['FINANCE', 'SUPER_ADMIN'],
  // payment-service — read the settlement/reconciliation ledger. Head office and the
  // director read these network aggregates (unsettled-by-method, revenue-by-method) on
  // /hq/payments and /hq/reports/export; nothing here settles or refunds anything, and the
  // capability that does (`paymentSettle`) is untouched. FINANCE cannot open /hq at all,
  // so before this the two screens were readable by SUPER_ADMIN alone.
  settlementRead: ['HEAD_OFFICE', 'DIREKTUR', 'FINANCE', 'SUPER_ADMIN'],
  // payout-service — REQUEST the release of a franchise owner's balance to their bank.
  hqPayout: ['FINANCE', 'SUPER_ADMIN'],
  // payout-service — APPROVE (or reject) a release somebody else requested. PYO-2, owner
  // decision 2026-09-17: maker-checker. FINANCE asks, a director or super admin answers,
  // and never the same person; nothing leaves a balance until this is exercised.
  hqPayoutApprove: ['DIREKTUR', 'SUPER_ADMIN'],
  // payout-service — courier earning rules. Was gated in the web console only; the
  // server had no matching guard at all, so this closes a real hole.
  earningRules: ['FINANCE', 'SUPER_ADMIN'],
  // Every service — write a GLOBAL-scope setting (a per-depot override needs only
  // depotAdmin). Replaces the `user.role !== 'SUPER_ADMIN'` string compare that was
  // copy-pasted into 14 settings endpoints.
  settingsGlobal: ['SUPER_ADMIN'],
  /*
   * Every service — READ the business tunables and their effective values.
   *
   * Six settings controllers carried ONE `@Can('depotAdmin')` on the class, so the schema
   * GET — a read of numbers like the scorecard weighting or the platform fee — was gated on
   * the capability that EDITS a depot. `depotAdmin` is MANAGER + SUPER_ADMIN, so head office
   * and the director could not read a single one.
   *
   * That was not theoretical (CA-2-19): /hq/scorecard reads `scorecardRevenueWeightPct` from
   * payout's slice and returns `<ErrorState>` for the whole page when it fails, so the depot
   * league table was a full-page error for HEAD_OFFICE and DIREKTUR — the two roles the rail
   * offers it to — and worked for nobody but the superuser. /hq/reconciliation (CA-2-11) hit
   * the same wall and printed the platform fee as "—" instead.
   *
   * Reading a tunable is not the power to change one: every write on those controllers keeps
   * `depotAdmin`, and a GLOBAL write still needs `settingsGlobal` on top. FINANCE is here
   * because the reconciliation statement is theirs.
   */
  settingsRead: ['MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'FINANCE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // auth-service — edit this very matrix. Guarded so that a super admin cannot be
  // removed from it (see the write service), otherwise the lock could be locked away.
  accessMatrixWrite: ['SUPER_ADMIN'],
  // auth-service — READ the staff directory. Wider than staffAdmin, which is the power
  // to change who holds which role: a manager needs the roster, not the switch.
  staffDirectory: ['HEAD_OFFICE', 'DIREKTUR', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  /*
   * auth-service — the same list, widened to FINANCE, but ONLY for `role=FRANCHISE_OWNER`
   * (the controller refuses FINANCE any other filter). Finance releases money to owners and
   * could not read their names: both payout screens fell back to "#abc12345" because the
   * lookup was a swallowed 403. They need who the owner is, not the whole staff roster.
   */
  staffDirectoryFinance: ['HEAD_OFFICE', 'DIREKTUR', 'MANAGER', 'FINANCE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // depot-service — read one depot in full (edit forms, HQ onboarding, payment setup).
  // Wider than depotAdmin because an owner reads their own depot's record.
  // KEPALA_DEPOT reads it too (2026-08-14): the operator shell's "Depot" tab pointed at a
  // screen gated on depotAdmin, so the operator was shown a door to a denial. Reading the
  // record is not the power to create or deactivate a depot — that stays depotAdmin, and
  // the screen now gates its write controls separately.
  depotDirectory: ['KEPALA_DEPOT', 'MANAGER', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  /*
   * The /hq DOOR, and nothing else.
   *
   * It used to be both: the door AND the capability on thirteen back-office controllers
   * (feature flags, SLA policy, support tickets, scheduled reports, export logs, the
   * incident register, system health, network subscriptions, the audit trail). Those are
   * now `hqBackOffice` below. Keeping them on one name was fine while the three roles
   * holding it were identical — and stopped being fine the moment a fourth role needed the
   * door: FINANCE would have arrived holding the SLA policy PUT and the incident POST as
   * a side effect of being let in. A door is not a lock, which is the whole subject of
   * this sweep.
   *
   * FINANCE is on this list. Measured 2026-09-02: seven of FINANCE's nineteen
   * capabilities have screens ONLY under /hq — refunds, HQ payouts, franchise payouts,
   * reconciliation, commission runs, tax settings, the invoice template — and three of
   * them (`refundQueue`, `hqPayout`, `commissionRuns`) are held by FINANCE and SUPER_ADMIN
   * and nobody else. With no door, approving a refund, paying a withdrawal and running
   * commissions were all jobs only the superuser account could do. That is the whole
   * reason for this line.
   *
   * MARKETING is deliberately NOT here (owner decision, 2 September 2026). It already has
   * a working depot console — campaigns, promotions, vouchers, churn, redemptions — and the
   * few /hq screens it owns open through PARTIAL_HQ_DOOR in apps/web/src/lib/hq-nav.ts.
   *
   * The rail decides what FINANCE actually sees: every /hq item carries the capability its
   * own page needs (`check-console-gates.mjs` holds that true), so this grant opens only the
   * doors whose capability FINANCE holds, not the whole console.
   */
  hqConsole: ['HEAD_OFFICE', 'DIREKTUR', 'FINANCE', 'SUPER_ADMIN'],
  /*
   * The back-office tooling that used to ride on `hqConsole`: feature flags, SLA policies,
   * support tickets, scheduled reports, export logs, the incident register, system health,
   * network subscriptions, the audit trail. Reads AND writes — the SLA policy is a PUT and
   * an incident is a POST — so this is a real power, not a view.
   *
   * Exactly the three roles that held `hqConsole` before FINANCE was added to the door, so
   * nothing anybody could do yesterday changed.
   */
  hqBackOffice: ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN'],
  // admin-service — a staff member's OWN notification channel preferences. Deliberately
  // the widest capability in this map and safely so: the row is keyed by the caller's auth
  // `sub`, so holding it lets an account change nothing but what its own phone buzzes for.
  // It used to be `hqConsole`, which is why the depot consoles' notification toggles were
  // React state that reset on reload — there was no route a depot account could call.
  ownNotifPrefs: [
    'STAFF_DEPOT',
    'KEPALA_DEPOT',
    'ASSISTANT_SUPERVISOR',
    'SUPERVISOR',
    'MANAGER',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'HEAD_OFFICE',
    'FINANCE',
    'HR',
    'MARKETING',
    'SUPER_ADMIN',
  ],
  // payout-service — READ franchise payout batches. Wider than hqPayout: head office
  // watches the queue, only finance releases money out of it.
  hqPayoutRead: ['HEAD_OFFICE', 'DIREKTUR', 'FINANCE', 'SUPER_ADMIN'],
  /*
   * FINANCE's own screens read four network figures through routes whose capability FINANCE
   * does not hold, so /hq/payments, /hq/reconciliation, /hq/franchise and the commission form
   * opened on a permission error (UAT 2026-10-14). Each of these is EXACTLY the existing
   * capability's roles plus FINANCE, applied to the one read route the screen needs.
   *
   * They are separate capabilities, not FINANCE added to `dashboard`, `orderReports`,
   * `depotDirectory` and `returnsRead`: those four also open nav doors (/hq/depots,
   * /hq/search, /hq/onboarding, the depot dashboard) and writes, and the door list above is
   * deliberately nine items long. Reading a figure is not holding the console it lives in.
   */
  // dashboard-service — `/dashboard/executive` and `/dashboard/network` only.
  dashboardFinance: [
    'HEAD_OFFICE',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'DIREKTUR',
    'FINANCE',
    'SUPER_ADMIN',
  ],
  // order-service — shipping-by-depot and refunds-by-depot (the reconciliation statement).
  orderReportsFinance: ['HEAD_OFFICE', 'MANAGER', 'DIREKTUR', 'FINANCE', 'SUPER_ADMIN'],
  // depot-service — the depot LIST (`GET depots/manage`) only; the full record stays
  // `depotDirectory`.
  depotDirectoryFinance: [
    'KEPALA_DEPOT',
    'MANAGER',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'FINANCE',
    'SUPER_ADMIN',
  ],
  // depot-service — the network gallon rollup the reconciliation statement prints.
  returnsReadFinance: [
    'KEPALA_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'HEAD_OFFICE',
    'DIREKTUR',
    'FRANCHISE_OWNER',
    'FINANCE',
    'SUPER_ADMIN',
  ],
  // payout-service — run/close courier commission periods.
  commissionRuns: ['FINANCE', 'SUPER_ADMIN'],
  // payout-service — READ the agreed per-depot commission percentages. Wider than
  // `commissionRuns` for the same reason `hqPayoutRead` is wider than `hqPayout`: the
  // reconciliation statement and the franchise screen SHOW the agreed cut to head office,
  // while applying a new scheme moves money and stays with finance. Measured, not guessed:
  // a browser pass as a real HEAD_OFFICE found both screens 403 on this read.
  commissionRead: ['HEAD_OFFICE', 'DIREKTUR', 'FINANCE', 'SUPER_ADMIN'],
  // payment-service — READ the HQ refund queue. Deciding a refund (approve/reject) moves
  // money and stays `refundQueue`; head office watching the queue does not.
  refundQueueRead: ['HEAD_OFFICE', 'DIREKTUR', 'FINANCE', 'SUPER_ADMIN'],
  // PR-7 — capabilities that were role tuples hardcoded in a controller. Each one is a
  // policy decision (who may write the catalogue, who may read money reports, who sets
  // tax), which means it belongs in the matrix a SUPER_ADMIN can retune at runtime rather
  // than in a constant only a redeploy can change. The seeded values below are exactly the
  // role tuples they replace — this widens nothing on its own.
  //
  // product-service — the whole catalogue write surface (products, categories, uploads).
  //
  // HEAD_OFFICE is the one entry here that is NOT the original role tuple. It was added
  // because `/hq/catalog` is reachable by HEAD_OFFICE, DIREKTUR and SUPER_ADMIN (see
  // `isHq` in the web app) while MANAGER is deliberately kept OUT of the HQ console — so
  // the set of people who could open the catalogue form and the set who could save it
  // intersected at SUPER_ADMIN alone. A head-office user filled the form and got a 403,
  // with nothing on screen explaining why. DIREKTUR stays out on purpose: it is an
  // oversight role everywhere else in this matrix and reads without writing.
  catalogWrite: ['MANAGER', 'HEAD_OFFICE', 'SUPER_ADMIN'],
  // order-service — network-wide order reporting.
  /*
   * DIREKTUR added 2026-08-17, measured not guessed: a per-role browser sweep found the
   * director 403-ing on /hq/analytics, /hq/reconciliation and /hq/reports/export — three
   * read-only aggregate screens a DEPOT MANAGER was already allowed to read. A director who
   * cannot read the company's own numbers while a depot manager can is an oversight, not a
   * policy. Read-only: nothing behind this capability writes, and none of it is per-person
   * data.
   */
  orderReports: ['HEAD_OFFICE', 'MANAGER', 'DIREKTUR', 'SUPER_ADMIN'],
  // order-service — the same reports scoped to one depot, which a depot head may read.
  orderReportsDepot: ['HEAD_OFFICE', 'MANAGER', 'SUPER_ADMIN', 'KEPALA_DEPOT', 'FRANCHISE_OWNER'],
  // order-service — audience-size reads behind the broadcast composer. Read-only (a count),
  // so DIREKTUR reads it for the same reason they read `orderReports` above: the company's
  // own numbers, not a marketing action — /hq/campaigns 403'd this for them until now.
  audienceReach: ['HEAD_OFFICE', 'SUPER_ADMIN', 'MARKETING', 'DIREKTUR'],
  // payment-service — the depot tax rate a receipt is printed with.
  taxSettings: ['HEAD_OFFICE', 'SUPER_ADMIN', 'FINANCE'],
  // loyalty-service — hand-adjust a customer's points balance. Money-adjacent.
  loyaltyAdjust: ['MANAGER', 'MARKETING', 'SUPER_ADMIN'],
  // loyalty-service + referral-service — read the programme's own numbers.
  loyaltyRead: ['MANAGER', 'HEAD_OFFICE', 'MARKETING', 'SUPER_ADMIN'],
  // loyalty-service — create and retire the reward catalogue.
  rewardCatalog: ['MARKETING', 'SUPER_ADMIN'],
  // customer-service — the marketing customer directory (segments, exports).
  customerDirectory: ['MARKETING', 'HEAD_OFFICE', 'SUPER_ADMIN'],
  /*
   * order-service + crm-service — moving an order through fulfilment, and the depot
   * notifications that ride on it. Depot floor staff hold it; it is not a money power.
   *
   * SUPERVISOR and ASSISTANT_SUPERVISOR were added after this gap was measured: they already
   * hold `tracking`, so /dashboard/tracking renders them a cancel button, and order-service
   * answered 403 every time they pressed it. Worse, delivery-service swallowed that 403 by
   * design (fail-open, so a courier's failure report is never lost) — leaving the delivery
   * FAILED, the order alive holding stock, the customer told nothing, and no history row at
   * all. A button with no authority behind it and no noise when it fails.
   *
   * Widened rather than hiding the button, on the owner's call: supervising a depot floor is
   * what this capability is named for. Note it also carries `POST /notifications` — the
   * WhatsApp send that rides along with fulfilment, and WhatsApp costs per message.
   */
  orderFulfilment: [
    'KEPALA_DEPOT',
    'MANAGER',
    'SUPERVISOR',
    'ASSISTANT_SUPERVISOR',
    'STAFF_DEPOT',
    'FRANCHISE_OWNER',
    'SUPER_ADMIN',
  ],
  // delivery-service — SLA and courier reporting across the network.
  deliveryReports: ['HEAD_OFFICE', 'MANAGER', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // depot-service — the depot operational report (one depot, its own numbers).
  depotOperationalReport: ['HEAD_OFFICE', 'MANAGER', 'KEPALA_DEPOT', 'FINANCE', 'FRANCHISE_OWNER', 'SUPER_ADMIN'],
  // auth-service — look up ONE customer by exact phone, before an act that would re-role
  // the account behind that number. Held by everyone who can trigger such an act: voucher
  // grants (marketing), the employee form (HR + the two office roles that can open it),
  // and depot managers. Narrowing it silently re-creates the C-5 bug where the
  // confirmation dialog never reached half the people who could promote a mistyped customer.
  customerPhoneLookup: ['MARKETING', 'MANAGER', 'SUPER_ADMIN', 'HR', 'HEAD_OFFICE', 'DIREKTUR'],
  // auth-service — resolve a batch of customer ids to public profiles, for the reseller
  // console's row labels. NOT `staffAdmin`, which is narrower (no MANAGER): reusing it
  // here would have quietly taken this read away from every depot manager.
  customerNameLookup: ['HEAD_OFFICE', 'MANAGER', 'SUPER_ADMIN'],
  // admin-service — the platform switches only a platform owner should hold: API keys,
  // feature flags, retention policy, security policy, system settings, webhooks.
  // Seeded to SUPER_ADMIN alone, exactly as the eight class-level decorators were.
  platformAdmin: ['SUPER_ADMIN'],
} as const satisfies Record<string, readonly Role[]>;

export type Capability = keyof typeof CAPABILITIES;

/**
 * Roles a bulk employee import may provision an account for. Deliberately excludes
 * every office and supervision role: hr-service provisions accounts server-side on
 * behalf of an HR user, so without this allowlist a CSV row would be a path to minting
 * an office/superuser/supervisor account — privilege escalation through a spreadsheet.
 * Anything above depot level is created by hand in the staff console instead.
 */
export const STAFF_IMPORT_ROLES = ['STAFF_DEPOT', 'KEPALA_DEPOT'] as const satisfies readonly Role[];

/**
 * The idle-session limit head office may set, and who it applies to.
 *
 * Applies ONLY to the roles that hold `hqConsole`. Customers, couriers and depot staff are
 * never signed out for idleness: every forced sign-out costs one SMS OTP, and a courier
 * between deliveries or a customer who orders weekly is not a risk. Their session ends only
 * when it has gone unused for the whole refresh lifetime (30 days).
 *
 * `min` is not arbitrary. Idleness is measured at a refresh, and a refresh only happens
 * when the 15-minute access token has run out, so the measurement is accurate to about one
 * access-token lifetime. A limit below twice that would sign out people who are working —
 * which is exactly the bug that ended every active session at the 15-minute mark.
 *
 * `0` means "off", and "never configured" is also off.
 */
export const HQ_IDLE_LIMIT = { off: 0, min: 30, max: 1440 } as const;

export type StaffImportRole = (typeof STAFF_IMPORT_ROLES)[number];

/**
 * Roles the HR module may set on an existing login when an employee's jabatan changes.
 *
 * Wider than an import allowlist because a promotion up the supervision chain (Asisten
 * SPV -> SPV) is ordinary HR work, and leaving the login behind is how someone ends up
 * with a new title and their old access. Still bounded: the office roles, DIREKTUR,
 * FRANCHISE_OWNER and SUPER_ADMIN are granted by hand in the staff console, never as a
 * side effect of editing an employee file.
 */
export const HR_MANAGED_ROLES = [
  'STAFF_DEPOT',
  'KEPALA_DEPOT',
  'ASSISTANT_SUPERVISOR',
  'SUPERVISOR',
  'MANAGER',
] as const satisfies readonly Role[];

export type HrManagedRole = (typeof HR_MANAGED_ROLES)[number];

/**
 * Who may grant each restricted role (AUTHZ-1, SEC-AUDIT CORE-1).
 *
 * `staffAdmin` — the power to invite staff — is held by HEAD_OFFICE as well, and the invite
 * write path refused exactly one role: CUSTOMER. So head office could invite its own phone
 * back as SUPER_ADMIN, which is a superuser holding every capability whether listed or not,
 * and nothing in the request was invalid enough for anything to log a refusal.
 *
 * The rule is not rank. A role is restricted when it holds a capability head office does
 * not, because granting it is a way to acquire that capability. DIREKTUR was the first
 * case written down; FINANCE (`hqPayout`, `refundIssue`), HR (`hrPayroll`), MANAGER
 * (`refundIssue`) and MARKETING are the same case, and leaving them out let head office mint
 * itself a FINANCE account and release a franchise owner's balance to a bank reference it
 * typed (XCUT-4). The spec derives the money half of this from the matrix, so a future edit
 * that hands a grantable role such a capability fails there.
 *
 * MANAGER is the one role HR may also grant: a promotion up the supervision chain is
 * ordinary HR work (see `HR_MANAGED_ROLES`), decided by the owner on 2026-09-11. Head office
 * holds `hrAdmin` too, so hr-service has to name the human actor rather than stay anonymous
 * — an anonymous internal call may grant no restricted role.
 *
 * A role absent from this map is unrestricted: any `staffAdmin` holder may grant it, and so
 * may an internal route, because those are bounded by their own allowlists
 * (`STAFF_IMPORT_ROLES`, `HR_MANAGED_ROLES`).
 */
export const RESTRICTED_GRANTS: Partial<Record<Role, readonly Role[]>> = {
  SUPER_ADMIN: ['SUPER_ADMIN'],
  DIREKTUR: ['SUPER_ADMIN'],
  FINANCE: ['SUPER_ADMIN'],
  HR: ['SUPER_ADMIN'],
  MARKETING: ['SUPER_ADMIN'],
  // Owner decision 2026-10-14: head office cannot mint more head office. Granting it hands over
  // `staffAdmin` itself, which is how a restricted role is acquired by a side door.
  HEAD_OFFICE: ['SUPER_ADMIN'],
  MANAGER: ['SUPER_ADMIN', 'HR'],
  // Owner decision 2026-12-11. An owner runs the depots they own, including decisions head office
  // does not hold (kasbon, leave, the approval queue), and head office can both invite an account
  // and name a depot's owner (`depotLifecycle`): so it could invite itself, attach itself to a depot
  // and hold those powers there. The depot's real owner is invited once, by the superuser.
  FRANCHISE_OWNER: ['SUPER_ADMIN'],
};

/**
 * The only roles a franchise owner hands out, or takes away (owner, 2026-12-29): the people who work
 * inside one depot. Everybody above them answers to head office, wherever they are placed.
 */
export const OWNER_GRANTABLE_ROLES = ['STAFF_DEPOT', 'KEPALA_DEPOT'] as const satisfies readonly Role[];

/**
 * Whether `actorRole` may grant `targetRole`.
 *
 * An unknown actor — an internal call that did not say who is asking — may grant an
 * unrestricted role and no restricted one (SEC-AUDIT CORE-2: the old comment here promised
 * "fail closed" for every role, and it only ever held for the restricted ones).
 */
export function canGrantRole(actorRole: Role | string | undefined | null, targetRole: Role | string): boolean {
  // A custom role is the one place "absent from the map" must NOT mean unrestricted: it is
  // minted by SUPER_ADMIN and carries whatever capabilities SUPER_ADMIN gave it, so letting a
  // `staffAdmin` holder (HEAD_OFFICE) hand it out would be the same side door the map closes.
  if (isCustomRoleKey(targetRole)) return actorRole === 'SUPER_ADMIN';
  if (actorRole === 'FRANCHISE_OWNER') {
    return (OWNER_GRANTABLE_ROLES as readonly string[]).includes(targetRole);
  }
  const grantors = (RESTRICTED_GRANTS as Record<string, readonly string[] | undefined>)[targetRole];
  if (!grantors) return true;
  return actorRole != null && grantors.includes(actorRole);
}

/**
 * Who may grant `targetRole` — the sentence a refusal needs, read from the map the rule
 * itself uses so the two cannot drift. An unrestricted role answers SUPER_ADMIN, who may
 * grant anything; that case is not reachable from a refusal, which is why it lives here
 * rather than as a fallback at each call site.
 */
export function grantorsFor(targetRole: Role | string): readonly string[] {
  if (isCustomRoleKey(targetRole)) return ['SUPER_ADMIN'];
  return (RESTRICTED_GRANTS as Record<string, readonly string[] | undefined>)[targetRole] ?? ['SUPER_ADMIN'];
}

/**
 * Every role that can be on the payroll — the whole enum except `CUSTOMER`.
 *
 * Wider than either allowlist above and deliberately so: those two bound what may be
 * ASSIGNED, this one bounds which employees may EXIST. A head-office clerk, a finance
 * officer and the super admin are all people who get paid, and the staff console can
 * invite them; refusing their employee record made every office invite fail.
 *
 * `CUSTOMER` stays out, and that exclusion is the whole point of the type — an end
 * customer is not headcount, and an employee record for one is always a mistake.
 * FRANCHISE_OWNER is in, because the type describes what is *acceptable*; whether an
 * owner gets an employee row is decided at the call site, not by a validation rule.
 */
export const EMPLOYABLE_ROLES = [
  'STAFF_DEPOT',
  'KEPALA_DEPOT',
  'ASSISTANT_SUPERVISOR',
  'SUPERVISOR',
  'MANAGER',
  'DIREKTUR',
  'FRANCHISE_OWNER',
  'HEAD_OFFICE',
  'FINANCE',
  'HR',
  'MARKETING',
  'SUPER_ADMIN',
] as const satisfies readonly Role[];

export type EmployableRole = (typeof EMPLOYABLE_ROLES)[number];

/**
 * SUPER_ADMIN edits to the map above, as a sparse patch: one entry per CHANGED
 * capability, holding the full replacement role list. An absent entry means "use the
 * compiled default", so an empty patch is byte-for-byte the behaviour of this file.
 *
 * That is what makes the whole feature fail safe: if the source of overrides is
 * unreachable there are simply no entries, and every guard falls back to the defaults
 * shipped in the binary rather than locking the platform out.
 */
export type CapabilityOverrides = Readonly<Record<string, readonly string[]>>;

let overrides: CapabilityOverrides = {};

/**
 * Replace the override snapshot. Called by the platform refresher on a timer, and
 * directly by tests — this is the only way the map becomes non-default, so a test that
 * never calls it sees the compiled matrix.
 */
export function loadOverrides(next: CapabilityOverrides): void {
  overrides = next;
}

/** The current patch (for the matrix editor + the /auth/me snapshot). */
export function currentOverrides(): CapabilityOverrides {
  return overrides;
}

// ---------------------------------------------------------------------------------------
// Custom roles and per-depot overrides
// ---------------------------------------------------------------------------------------

/** How far a custom role's reach goes — the same three shapes the built-ins already have. */
export type CustomRoleScope = 'LOCKED' | 'RESOLVED' | 'GLOBAL';

export interface CustomRoleDef {
  readonly key: string;
  readonly name: string;
  readonly scope: CustomRoleScope;
}

/** One per-depot exception to the global matrix. DENY beats GRANT beats the global list. */
export interface DepotOverride {
  readonly capability: string;
  readonly roleKey: string;
  readonly depotId: string;
  readonly effect: 'GRANT' | 'DENY';
}

/**
 * Capabilities no custom role may hold, globally or per depot. Each one is a way to acquire
 * more access: editing the matrix, inviting staff (and so minting roles), rewriting the
 * hierarchy that decides depot scope, and the network-wide settings. The service refuses
 * them at write time; `can()` refuses them again at read time, so a row that got into the
 * table by hand still grants nothing.
 */
export const CUSTOM_FORBIDDEN: readonly Capability[] = [
  'accessMatrixWrite',
  // HD-5: who reads which legal entity's data in the AI web — the same kind of power — and the
  // dating of depots and employees to an entity, which decides whose data the AI web shows. The
  // second is a network power with no depot fence on its routes, so a per-depot GRANT of it would
  // reach every depot: refused for every role, like the rest of this list.
  'legalEntityAiAccess',
  'legalEntityAdmin',
  // AI-5: the n8n machine account's, never a person's. A network-wide write into head office's
  // feed with no depot fence, so a per-depot GRANT of it would reach every depot.
  'franchiseApplicationNotify',
  // AI-9: the n8n machine account's, same reasoning.
  'morningSummaryNotify',
  // AI-7c: the n8n machine account's, same reasoning.
  'aiAccessRequestNotify',
  // HD-18: the n8n machine account's two, same reasoning.
  'orderStatusByPhone',
  'customerReminderNotify',
  // WhatsApp ordering: the n8n machine account's, it creates and cancels orders for a customer.
  'orderViaWhatsApp',
  // HD-15: the n8n machine account's, same reasoning.
  'maintenanceDueNotify',
  // HD-14: the n8n machine account's permit/lab-test sweep, same reasoning.
  'complianceDueNotify',
  'qualityHoldNotify',
  // HD-14: ending a quality hold is head office's alone (owner decision); a custom role must never
  // hold it. Starting one stays grantable: stopping is the safe direction.
  'depotQualityHoldEnd',
  // AI-26: the n8n machine account's, same reasoning.
  'salesReportNotify',
  // AI-14: the n8n machine account's, same reasoning.
  'aiLeadNotify',
  // AI-29/AI-31: the n8n machine account's, same reasoning; and who may switch agents on or change their caps.
  'aiAgentNotify',
  // AI-11: the machine account's CS notice, same reasoning.
  'aiCsNotify',
  // HD-12/HD-13: the AI web machine account's STOP-list sync; cost and caps are the owner's side.
  'waOptOutSync',
  'waManage',
  'aiReadAgent',
  'aiTeamManage',
  // HD-23: approving a bill sends it to every owner of the entity's depots; generating is n8n's.
  'partnerBillApprove',
  'partnerBillGenerate',
  'partnerBillRemind',
  'staffAdmin',
  'staffDelete',
  'hierarchyAdmin',
  'settingsGlobal',
  'platformAdmin',
  // hr-service passes the caller's role into canGrantRole when it changes a jabatan, so holding
  // hrAdmin / employeeAssign is a way to hand out built-in roles.
  'hrAdmin',
  'employeeAssign',
  // AREA-1: which depot owns a B2B prospect is head office's arbitration, never a per-depot grant.
  'b2bProspectReassign',
  // Read for FRANCHISE_OWNER alone (`@OwnerCan`, `ownerCan`): on a custom role they would do nothing.
  'ownerMoney',
  'ownerPrice',
  'ownerDepot',
  'ownerStaff',
];

/**
 * SUPER_ADMIN's settings for one BUILT-IN role. Sparse like the matrix: a role with no entry
 * behaves exactly as compiled. `name`/`description` are display only. `scope` replaces the
 * compiled depot reach, `disabled` makes the role hold nothing and be unassignable.
 */
export interface RoleSetting {
  readonly roleKey: string;
  readonly name?: string | null;
  readonly description?: string | null;
  readonly scope?: CustomRoleScope | null;
  readonly disabled?: boolean;
  /** ISO time of the last edit, so a form can send it back as `seenUpdatedAt`. Not enforced on read. */
  readonly updatedAt?: string;
}

/** Roles that can never be disabled: the superuser, and the end customer every account starts as. */
export const UNDISABLEABLE_ROLES: readonly Role[] = ['SUPER_ADMIN', 'CUSTOMER'];

/**
 * Roles whose depot reach is not a setting. SUPER_ADMIN and CUSTOMER are outside the depot model,
 * and FRANCHISE_OWNER reaches exactly the depots whose owner row names them (`Depot.owners`,
 * resolved by depot-service like a supervisor's set). A scope flag would let a SUPER_ADMIN
 * widen an owner past the depots they own, or lock them out of their own.
 */
export const SCOPE_FIXED_ROLES: readonly Role[] = ['SUPER_ADMIN', 'CUSTOMER', 'FRANCHISE_OWNER'];

export function isCustomRoleKey(role: string | null | undefined): boolean {
  return typeof role === 'string' && role.startsWith('C_');
}

let customRoles: ReadonlyMap<string, CustomRoleDef> = new Map();
let roleSettings: ReadonlyMap<string, RoleSetting> = new Map();
let depotOverrides: ReadonlyMap<string, 'GRANT' | 'DENY'> = new Map();

const SEP = '\u0000';
const depotKey = (capability: string, roleKey: string, depotId: string): string =>
  [capability, roleKey, depotId].join(SEP);

/** Replace the ACTIVE custom roles (archived ones are simply absent). */
export function loadCustomRoles(next: readonly CustomRoleDef[]): void {
  customRoles = new Map(next.map((r) => [r.key, r]));
}

export function loadRoleSettings(next: readonly RoleSetting[]): void {
  roleSettings = new Map(next.map((r) => [r.roleKey, r]));
}

export function currentRoleSettings(): readonly RoleSetting[] {
  return [...roleSettings.values()];
}

/** Whether a built-in role has been switched off. SUPER_ADMIN and CUSTOMER cannot be. */
export function isRoleDisabled(role: string | null | undefined): boolean {
  if (role == null || (UNDISABLEABLE_ROLES as readonly string[]).includes(role)) return false;
  return roleSettings.get(role)?.disabled === true;
}

/** A built-in role's scope as SUPER_ADMIN set it, if they did. Fixed roles never answer. */
export function roleScopeSetting(role: string | null | undefined): CustomRoleScope | undefined {
  if (role == null || (SCOPE_FIXED_ROLES as readonly string[]).includes(role)) return undefined;
  return roleSettings.get(role)?.scope ?? undefined;
}

export function currentCustomRoles(): readonly CustomRoleDef[] {
  return [...customRoles.values()];
}

export function loadDepotOverrides(next: readonly DepotOverride[]): void {
  depotOverrides = new Map(next.map((o) => [depotKey(o.capability, o.roleKey, o.depotId), o.effect]));
}

export function currentDepotOverrides(): readonly DepotOverride[] {
  return [...depotOverrides.entries()].map(([k, effect]) => {
    const [capability, roleKey, depotId] = k.split(SEP);
    return { capability, roleKey, depotId, effect };
  });
}

/**
 * The scope of a custom role, or `undefined` for a built-in. A custom key that is not in the
 * active snapshot (archived, deleted, or simply not loaded yet) answers `LOCKED`: the
 * narrowest shape, so an unknown role can only ever see less, never the whole network.
 */
export function customRoleScope(role: string | null | undefined): CustomRoleScope | undefined {
  if (!isCustomRoleKey(role)) return undefined;
  return customRoles.get(role as string)?.scope ?? 'LOCKED';
}

/**
 * Roles holding `capability` right now: the override if one exists, else the compiled
 * default. An unknown capability name resolves to nobody — a typo denies rather than
 * grants (`Capability` makes that a compile error at every call site we control).
 *
 * hasOwnProperty, not `overrides[capability] ?? …`: the patch is parsed from JSON off
 * the wire, so a key like `constructor` must not resolve through the prototype.
 */
export function rolesFor(capability: string): readonly string[] {
  if (Object.prototype.hasOwnProperty.call(overrides, capability)) {
    return overrides[capability];
  }
  // hasOwnProperty on BOTH maps. A plain `CAPABILITIES[name] ?? []` would answer
  // `rolesFor('constructor')` with Object itself, and the `.includes()` below would
  // then throw on a function instead of denying.
  if (Object.prototype.hasOwnProperty.call(CAPABILITIES, capability)) {
    return (CAPABILITIES as Record<string, readonly string[]>)[capability];
  }
  return [];
}

/** Every capability with the roles that hold it right now (defaults + overrides). */
export function effectiveMatrix(): Record<Capability, readonly string[]> {
  const out = {} as Record<Capability, readonly string[]>;
  for (const capability of Object.keys(CAPABILITIES) as Capability[]) {
    out[capability] = rolesFor(capability);
  }
  return out;
}

/** Every capability a role holds right now. SUPER_ADMIN holds all of them. */
export function capabilitiesFor(role: string | null | undefined): Capability[] {
  return (Object.keys(CAPABILITIES) as Capability[]).filter((c) => can(c, role));
}

/**
 * Whether a role holds a capability. SUPER_ADMIN holds every one (superuser).
 *
 * The short-circuit stays ABOVE the override lookup deliberately: even a corrupt or
 * hostile override row cannot lock the superuser out of the console that fixes it.
 *
 * `depotIds` is the depot(s) the request touches, when it names any. With it:
 *   1. a DENY at any of them wins outright;
 *   2. otherwise the global list decides;
 *   3. otherwise a GRANT at EVERY one of them allows it (never a partial grant).
 * Without it only the global list applies, so a depot-only GRANT never opens an endpoint
 * that names no depot.
 *
 * A custom role is checked against the ACTIVE snapshot first. One that is archived,
 * deleted or not yet loaded holds nothing, and `CUSTOM_FORBIDDEN` is refused here as well as
 * at write time.
 */
export function can(
  capability: Capability,
  role: string | null | undefined,
  depotIds?: readonly string[],
): boolean {
  if (role === 'SUPER_ADMIN') {
    return true;
  }
  if (role == null) return false;
  if (isRoleDisabled(role)) return false;
  if (isCustomRoleKey(role)) {
    if (!customRoles.has(role) || (CUSTOM_FORBIDDEN as readonly string[]).includes(capability)) {
      return false;
    }
  }
  const ids = depotIds ?? [];
  if (ids.length > 0 && depotOverrides.size > 0) {
    if (ids.some((id) => depotOverrides.get(depotKey(capability, role, id)) === 'DENY')) {
      return false;
    }
  }
  if ((rolesFor(capability) as readonly string[]).includes(role)) {
    return true;
  }
  return (
    ids.length > 0 &&
    ids.every((id) => depotOverrides.get(depotKey(capability, role, id)) === 'GRANT')
  );
}

export * from './b2b-prospect';
