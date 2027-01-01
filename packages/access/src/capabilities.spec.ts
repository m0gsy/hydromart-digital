import {
  CAPABILITIES,
  CUSTOM_FORBIDDEN,
  STAFF_IMPORT_ROLES,
  canGrantRole,
  can,
  grantorsFor,
  rolesFor,
  loadCustomRoles,
  loadOverrides,
  type Capability,
} from './index';

/*
 * O7. Depositing a shift's COD cash was a hard `@Roles(STAFF_DEPOT)` in delivery-service,
 * so the two halves of one money flow were governed in two different places and only the
 * verifying half could be changed from the roles screen. Same people as before; the point
 * is that the list is now a row.
 */
describe('courierDeposit (O7)', () => {
  it('starts as exactly what the hard guard allowed', () => {
    expect(CAPABILITIES.courierDeposit).toEqual(['STAFF_DEPOT']);
    expect(can('courierDeposit', 'STAFF_DEPOT')).toBe(true);
  });

  it('does not hand depositing to the people who verify it', () => {
    // Whoever counts the money must not be whoever declares how much there was — the
    // two capabilities exist separately for that reason, and widening one must not
    // quietly widen the other.
    expect(can('courierDeposit', 'KEPALA_DEPOT')).toBe(false);
    expect(can('courierSettle', 'STAFF_DEPOT')).toBe(false);
  });
});

describe('CAPABILITIES', () => {
  it('grants a capability only to its listed roles', () => {
    expect(can('inventoryWrite', 'KEPALA_DEPOT')).toBe(true);
    expect(can('inventoryWrite', 'HEAD_OFFICE')).toBe(false); // read-only, not write
    expect(can('payout', 'FRANCHISE_OWNER')).toBe(true);
    // SUPER_ADMIN is a superuser: holds every capability even when not listed.
    expect(can('payout', 'SUPER_ADMIN')).toBe(true);
    expect(can('courierPayout', 'SUPER_ADMIN')).toBe(true);
  });

  it('rejects null / empty / customer roles', () => {
    expect(can('orderQueue', null)).toBe(false);
    expect(can('orderQueue', undefined)).toBe(false);
    expect(can('orderQueue', '')).toBe(false);
    expect(can('orderQueue', 'CUSTOMER')).toBe(false);
  });

  it('read capability is a superset of its write sibling', () => {
    for (const w of CAPABILITIES.inventoryWrite) {
      expect(CAPABILITIES.inventoryRead).toContain(w);
    }
    for (const w of CAPABILITIES.resellerAdmin) {
      expect(CAPABILITIES.resellerView).toContain(w);
    }
    for (const w of CAPABILITIES.depotCrmWrite) {
      expect(CAPABILITIES.depotCrm).toContain(w);
    }
  });

  it('lets HR read the customer & reseller directories but not write them', () => {
    expect(can('depotCrm', 'HR')).toBe(true);
    expect(can('resellerView', 'HR')).toBe(true);
    expect(can('resellerAdmin', 'HR')).toBe(false);
    expect(can('depotCrmWrite', 'HR')).toBe(false);
    // HR must never gain the staff directory: inviteStaff takes an arbitrary role.
    expect(can('staffAdmin', 'HR')).toBe(false);
  });

  it('lets every role that can open the HQ catalogue also save it', () => {
    // The HQ console admits HEAD_OFFICE, DIREKTUR and SUPER_ADMIN; MANAGER is kept out of
    // it on purpose. Before HEAD_OFFICE was added, the only role that could both open
    // /hq/catalog and write the catalogue was SUPER_ADMIN, so the form 403'd for the very
    // role it was built for. Pinned so a future trim cannot silently reopen that gap.
    expect(can('catalogWrite', 'HEAD_OFFICE')).toBe(true);
    expect(can('catalogWrite', 'MANAGER')).toBe(true);
    // Oversight roles read the catalogue, they do not write it.
    expect(can('catalogWrite', 'DIREKTUR')).toBe(false);
    expect(can('catalogWrite', 'KEPALA_DEPOT')).toBe(false);
    expect(can('catalogWrite', 'CUSTOMER')).toBe(false);
  });

  it('never lets a bulk employee import provision an office/superuser account', () => {
    expect(STAFF_IMPORT_ROLES).not.toContain('HEAD_OFFICE');
    expect(STAFF_IMPORT_ROLES).not.toContain('SUPER_ADMIN');
    expect(STAFF_IMPORT_ROLES).not.toContain('CUSTOMER');
    expect(STAFF_IMPORT_ROLES).toContain('KEPALA_DEPOT');
  });

  /*
   * Measured, not assumed. A browser pass signed in as a REAL head-office account — the
   * first time one existed — found 28 of the 63 HQ routes answering 403, and the single
   * biggest cause was the depot LIST being gated by the depot WRITE capability. The console
   * admits HEAD_OFFICE and DIREKTUR, neither holds `depotAdmin`, and sixteen pages read
   * that list: a network console that could not enumerate its own network.
   *
   * The rule pinned here is narrow and checkable: reading the directory is
   * `depotDirectory`, changing it is `depotAdmin`, and the read is at least as wide as the
   * write.
   */
  it('lets every role that can open the HQ console read the depot directory', () => {
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']) {
      expect(can('depotDirectory', role)).toBe(true);
    }
    // ...while changing a depot stays with the roles that run one.
    expect(can('depotAdmin', 'HEAD_OFFICE')).toBe(false);
    expect(can('depotAdmin', 'DIREKTUR')).toBe(false);
    for (const w of CAPABILITIES.depotAdmin) {
      expect(CAPABILITIES.depotDirectory).toContain(w);
    }
  });

  /*
   * 2026-10-15 gap pass. Each of these was a screen shown to a role whose server call 403s,
   * fixed by giving the READ its own capability rather than widening the write.
   */
  it('keeps opening and closing a depot with head office, not the depot manager', () => {
    expect(can('depotLifecycle', 'HEAD_OFFICE')).toBe(true);
    expect(can('depotLifecycle', 'DIREKTUR')).toBe(true);
    expect(can('depotLifecycle', 'SUPER_ADMIN')).toBe(true);
    expect(can('depotLifecycle', 'MANAGER')).toBe(false);
    expect(can('depotLifecycle', 'FINANCE')).toBe(false);
    // The depot manager still edits the depot they run.
    expect(can('depotAdmin', 'MANAGER')).toBe(true);
    // Whoever may create a depot must be able to read the directory it lands in.
    for (const w of CAPABILITIES.depotLifecycle) {
      expect(CAPABILITIES.depotDirectory).toContain(w);
    }
  });

  // HD-5, owner decision 2026-11-22: head office enters the legal entities; only the superuser
  // decides which role reads which entity in the AI web, and a custom role never can.
  it('gives the legal entities to head office and the AI-web matrix to the superuser', () => {
    expect(CAPABILITIES.legalEntityAdmin).toEqual(['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']);
    expect(can('legalEntityAdmin', 'HR')).toBe(false);
    expect(can('legalEntityAdmin', 'MANAGER')).toBe(false);
    expect(CAPABILITIES.legalEntityAiAccess).toEqual(['SUPER_ADMIN']);
    expect(can('legalEntityAiAccess', 'HEAD_OFFICE')).toBe(false);
    expect(CUSTOM_FORBIDDEN).toContain('legalEntityAiAccess');
    // A network power with no depot fence: never a custom role's, never granted per depot.
    expect(CUSTOM_FORBIDDEN).toContain('legalEntityAdmin');
  });

  // HD-16 (D22): the depot fixed-cost sheet is finance and head office only.
  it('gives the depot fixed costs to finance and head office, not to depots', () => {
    expect(CAPABILITIES.depotCostAdmin).toEqual(['FINANCE', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']);
    expect(can('depotCostAdmin', 'MANAGER')).toBe(false);
    expect(can('depotCostAdmin', 'FRANCHISE_OWNER')).toBe(false);
  });

  // HD-16: head office authors SOPs; HR may read the list and chase the unread.
  it('lets head office write SOPs and HR read them', () => {
    expect(CAPABILITIES.sopManage).toEqual(['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']);
    expect(can('sopManage', 'HR')).toBe(false);
    expect(CAPABILITIES.sopRead).toEqual(['HR', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']);
    expect(can('sopRead', 'KEPALA_DEPOT')).toBe(false);
    expect(CUSTOM_FORBIDDEN).not.toContain('sopManage');
  });

  // HD-21: CRM calon mitra caps; custom roles (Sales, Sales Lead) get them by matrix override.
  it('gives the prospect CRM caps their built-in holders and keeps them grantable', () => {
    expect(CAPABILITIES.prospectRead).toEqual(['MARKETING', 'DIREKTUR', 'HEAD_OFFICE', 'SUPER_ADMIN']);
    expect(CAPABILITIES.prospectCrm).toEqual(['MARKETING', 'SUPER_ADMIN']);
    expect(CAPABILITIES.prospectSettings).toEqual(['SUPER_ADMIN']);
    expect(can('prospectCrm', 'HEAD_OFFICE')).toBe(false);
    expect(can('prospectRead', 'KEPALA_DEPOT')).toBe(false);
    for (const c of ['prospectRead', 'prospectCrm', 'prospectSettings'] as const) {
      expect(CUSTOM_FORBIDDEN).not.toContain(c);
    }
  });

  // AREA-1: B2B prospect caps. Sales Depot is a custom role granted Work only.
  it('gives the B2B prospect caps their holders; only reassign is forbidden to custom roles', () => {
    expect(CAPABILITIES.b2bProspectRead).toEqual(['KEPALA_DEPOT', 'MARKETING', 'HEAD_OFFICE', 'DIREKTUR', 'FRANCHISE_OWNER', 'SUPER_ADMIN']);
    expect(CAPABILITIES.b2bProspectWork).toEqual(['KEPALA_DEPOT', 'MARKETING', 'HEAD_OFFICE', 'FRANCHISE_OWNER', 'SUPER_ADMIN']);
    expect(CAPABILITIES.b2bProspectManage).toEqual(['KEPALA_DEPOT', 'MARKETING', 'HEAD_OFFICE', 'FRANCHISE_OWNER', 'SUPER_ADMIN']);
    expect(CAPABILITIES.b2bProspectImport).toEqual(['MARKETING', 'HEAD_OFFICE', 'SUPER_ADMIN']);
    expect(CAPABILITIES.b2bProspectExport).toEqual(['KEPALA_DEPOT', 'MARKETING', 'HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']);
    expect(CAPABILITIES.b2bProspectReassign).toEqual(['HEAD_OFFICE', 'SUPER_ADMIN']);
    expect(can('b2bProspectImport', 'KEPALA_DEPOT')).toBe(false);
    expect(can('b2bProspectReassign', 'MARKETING')).toBe(false);
    for (const c of ['b2bProspectRead', 'b2bProspectWork', 'b2bProspectManage', 'b2bProspectImport', 'b2bProspectExport'] as const) {
      expect(CUSTOM_FORBIDDEN).not.toContain(c);
    }
    expect(CUSTOM_FORBIDDEN).toContain('b2bProspectReassign');
  });

  it('lets a custom Sales Depot role hold Work but not Export or Reassign', () => {
    loadCustomRoles([{ key: 'C_sales', name: 'Sales Depot', scope: 'LOCKED' }]);
    loadOverrides({ b2bProspectWork: ['C_sales'], b2bProspectReassign: ['C_sales'] });
    expect(can('b2bProspectWork', 'C_sales')).toBe(true);
    expect(can('b2bProspectExport', 'C_sales')).toBe(false);
    expect(can('b2bProspectReassign', 'C_sales')).toBe(false);
    loadOverrides({});
    loadCustomRoles([]);
  });

  // HD-15B: head office writes visit templates; supervisors conduct visits, a manager does not.
  // Owner decision 2027-01-01: an assistant supervisor decides what the people of their company depots
  // ask for. Which depot is the services' to check; the supervisor and the head of depot hold none of it.
  it('lets an assistant supervisor decide kasbon, leave and expense claims, and no supervisor or head of depot', () => {
    for (const cap of ['kasbonApprove', 'leaveApprove', 'expenseApprove'] as const) {
      expect({ cap, held: can(cap, 'ASSISTANT_SUPERVISOR') }).toEqual({ cap, held: true });
      expect({ cap, held: can(cap, 'SUPERVISOR') }).toEqual({ cap, held: false });
      expect({ cap, held: can(cap, 'KEPALA_DEPOT') }).toEqual({ cap, held: false });
    }
  });

  it('lets head office write visit templates and supervisors conduct visits', () => {
    expect(CAPABILITIES.visitTemplateManage).toEqual(['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']);
    expect(CAPABILITIES.visitConduct).toEqual(['ASSISTANT_SUPERVISOR', 'SUPERVISOR', 'SUPER_ADMIN']);
    expect(can('visitConduct', 'MANAGER')).toBe(false);
    expect(can('visitTemplateManage', 'SUPERVISOR')).toBe(false);
    expect(CUSTOM_FORBIDDEN).not.toContain('visitTemplateManage');
    expect(CUSTOM_FORBIDDEN).not.toContain('visitConduct');
  });

  // HD-15B PR-4: who reads visits and who closes a finding's follow-up.
  it('lets the depot side and head office read visits, and the depot side close findings', () => {
    expect(CAPABILITIES.visitRead).toEqual([
      'KEPALA_DEPOT',
      'ASSISTANT_SUPERVISOR',
      'SUPERVISOR',
      'MANAGER',
      'HEAD_OFFICE',
      'DIREKTUR',
      'FRANCHISE_OWNER',
      'SUPER_ADMIN',
    ]);
    expect(CAPABILITIES.visitFollowUp).toEqual([
      'KEPALA_DEPOT',
      'ASSISTANT_SUPERVISOR',
      'SUPERVISOR',
      'MANAGER',
      'FRANCHISE_OWNER',
      'SUPER_ADMIN',
    ]);
    expect(can('visitRead', 'STAFF_DEPOT')).toBe(false);
    expect(can('visitFollowUp', 'HEAD_OFFICE')).toBe(false);
    expect(CUSTOM_FORBIDDEN).not.toContain('visitRead');
    expect(CUSTOM_FORBIDDEN).not.toContain('visitFollowUp');
  });

  // AI-5: n8n raises "new franchise application" with its machine token's scopes; the people
  // told are the ones who review applications, and nobody else gets to raise it.
  it('leaves raising the franchise-application notification to the machine account', () => {
    expect(CAPABILITIES.franchiseApplicationNotify).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'MARKETING', 'MANAGER']) {
      expect(can('franchiseApplicationNotify', role)).toBe(false);
    }
    expect(CUSTOM_FORBIDDEN).toContain('franchiseApplicationNotify');
    expect(CAPABILITIES.franchiseApplications).toEqual(['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']);
  });

  // HD-11: the door to "what waits for my decision" is every staff role; the answer itself only
  // names the queues the caller decides. Owners are fenced by ownership, not by depot scope.
  it('opens the pending-approval counts to every staff role, not owners or customers', () => {
    for (const role of ['STAFF_DEPOT', 'SUPERVISOR', 'MARKETING', 'HEAD_OFFICE', 'FINANCE', 'HR', 'MANAGER']) {
      expect(can('pendingApprovals', role)).toBe(true);
    }
    expect(can('pendingApprovals', 'FRANCHISE_OWNER')).toBe(false);
    expect(can('pendingApprovals', 'CUSTOMER')).toBe(false);
  });

  // HD-6: same door as pendingApprovals; the depot scope and the legal-entity matrix do the fencing.
  it('opens the AI read API to every staff role but owners and customers, and to custom roles', () => {
    expect([...CAPABILITIES.aiRead].sort()).toEqual([...CAPABILITIES.pendingApprovals].sort());
    expect(can('aiRead', 'FRANCHISE_OWNER')).toBe(false);
    expect(can('aiRead', 'CUSTOMER')).toBe(false);
    expect(CUSTOM_FORBIDDEN).not.toContain('aiRead');
  });

  // AI-9: n8n only triggers the Direksi morning summary; no human role raises it.
  it('leaves triggering the morning summary to the machine account', () => {
    expect(CAPABILITIES.morningSummaryNotify).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'MARKETING', 'MANAGER']) {
      expect(can('morningSummaryNotify', role)).toBe(false);
    }
    expect(CUSTOM_FORBIDDEN).toContain('morningSummaryNotify');
  });

  // AI-7c: n8n only raises "someone asks for AI web access"; no human role does.
  it('leaves raising an AI access request to the machine account', () => {
    expect(CAPABILITIES.aiAccessRequestNotify).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'MARKETING', 'MANAGER']) {
      expect(can('aiAccessRequestNotify', role)).toBe(false);
    }
    expect(CUSTOM_FORBIDDEN).toContain('aiAccessRequestNotify');
  });

  // WhatsApp ordering: n8n only; no human or custom role places or cancels an order for a customer.
  it('leaves WhatsApp ordering to the machine account', () => {
    expect(CAPABILITIES.orderViaWhatsApp).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'KEPALA_DEPOT', 'STAFF_DEPOT', 'FRANCHISE_OWNER', 'CUSTOMER']) {
      expect(can('orderViaWhatsApp', role)).toBe(false);
    }
    expect(CUSTOM_FORBIDDEN).toContain('orderViaWhatsApp');
  });

  // HD-18: n8n only; no human role reads an order by phone or triggers customer reminders.
  it('leaves the HD-18 n8n routes to the machine account', () => {
    for (const cap of ['orderStatusByPhone', 'customerReminderNotify'] as const) {
      expect(CAPABILITIES[cap]).toEqual(['SUPER_ADMIN']);
      for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'MARKETING', 'MANAGER']) {
        expect(can(cap, role)).toBe(false);
      }
      expect(CUSTOM_FORBIDDEN).toContain(cap);
    }
  });

  // HD-15: n8n only triggers the daily maintenance-due sweep; no human role raises it.
  it('leaves the maintenance-due sweep to the machine account', () => {
    expect(CAPABILITIES.maintenanceDueNotify).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'MANAGER', 'KEPALA_DEPOT']) {
      expect(can('maintenanceDueNotify', role)).toBe(false);
    }
    expect(CUSTOM_FORBIDDEN).toContain('maintenanceDueNotify');
  });

  // HD-14: starting a hold is quick and urgent (Kepala may), ending is risky (head office only).
  it('lets Kepala start a quality hold but only head office end it', () => {
    expect(can('depotQualityHoldStart', 'KEPALA_DEPOT')).toBe(true);
    expect(can('depotQualityHoldEnd', 'KEPALA_DEPOT')).toBe(false);
    expect(can('depotQualityHoldEnd', 'HEAD_OFFICE')).toBe(true);
    expect(can('depotCompliance', 'KEPALA_DEPOT')).toBe(true);
    expect(can('depotQualityHoldStart', 'MANAGER')).toBe(false);
    expect(CAPABILITIES.complianceDueNotify).toEqual(['SUPER_ADMIN']);
    expect(can('complianceDueNotify', 'HEAD_OFFICE')).toBe(false);
    expect(CUSTOM_FORBIDDEN).toContain('complianceDueNotify');
    expect(CAPABILITIES.qualityHoldNotify).toEqual(['SUPER_ADMIN']);
    expect(can('qualityHoldNotify', 'HEAD_OFFICE')).toBe(false);
    expect(CUSTOM_FORBIDDEN).toContain('qualityHoldNotify');
    expect(CUSTOM_FORBIDDEN).toContain('depotQualityHoldEnd');
    expect(CUSTOM_FORBIDDEN).not.toContain('depotQualityHoldStart');
    // the held-orders list is its own right, grantable, and not the court that ends a hold
    expect(CAPABILITIES.qualityHoldOrders).toEqual(['KEPALA_DEPOT', 'HEAD_OFFICE', 'FRANCHISE_OWNER', 'SUPER_ADMIN']);
    expect(can('qualityHoldOrders', 'MANAGER')).toBe(false);
    expect(CUSTOM_FORBIDDEN).not.toContain('qualityHoldOrders');
  });

  // AI-26: n8n only triggers the weekly Sales report notice; no human role raises it.
  it('leaves the weekly Sales report notice to the machine account', () => {
    expect(CAPABILITIES.salesReportNotify).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'MARKETING', 'MANAGER']) {
      expect(can('salesReportNotify', role)).toBe(false);
    }
    expect(CUSTOM_FORBIDDEN).toContain('salesReportNotify');
  });

  // AI-14: n8n only relays the public form lead notice; no human role raises it.
  it('leaves the form lead notice to the machine account', () => {
    expect(CAPABILITIES.aiLeadNotify).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'MARKETING', 'MANAGER']) {
      expect(can('aiLeadNotify', role)).toBe(false);
    }
    expect(CUSTOM_FORBIDDEN).toContain('aiLeadNotify');
  });

  // HD-12/HD-13: WhatsApp number 1. The cashier issues opt-in codes, finance reads cost, Direksi edits caps; the STOP-list sync is the AI web machine's.
  it('splits the WhatsApp caps and leaves the STOP-list sync to the machine account', () => {
    expect(can('waOptInIssue', 'KEPALA_DEPOT')).toBe(true);
    expect(can('waOptInIssue', 'FINANCE')).toBe(false);
    expect(can('waCostRead', 'FINANCE')).toBe(true);
    expect(can('waCostRead', 'KEPALA_DEPOT')).toBe(false);
    expect(CAPABILITIES.waManage).toEqual(['DIREKTUR', 'SUPER_ADMIN']);
    expect(CAPABILITIES.waOptOutSync).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'MARKETING', 'MANAGER']) expect(can('waOptOutSync', role)).toBe(false);
    expect(CUSTOM_FORBIDDEN).toContain('waOptOutSync');
    expect(CUSTOM_FORBIDDEN).toContain('waManage');
    expect(CUSTOM_FORBIDDEN).not.toContain('waOptInIssue');
  });

  // AI-29/AI-31: Direksi and SUPER_ADMIN manage the AI team; boss roles and head office may only stop.
  it('splits the AI team into read, manage (Direksi) and stop, and leaves the agent notice to the machine', () => {
    expect(CAPABILITIES.aiTeamManage).toEqual(['DIREKTUR', 'SUPER_ADMIN']);
    expect(can('aiTeamManage', 'HEAD_OFFICE')).toBe(false);
    expect(can('aiTeamStop', 'HEAD_OFFICE')).toBe(true);
    expect(can('aiTeamRead', 'FINANCE')).toBe(true);
    expect(can('aiTeamStop', 'FINANCE')).toBe(false);
    expect(CAPABILITIES.aiAgentNotify).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'MARKETING']) expect(can('aiAgentNotify', role)).toBe(false);
    expect(CUSTOM_FORBIDDEN).toEqual(expect.arrayContaining(['aiAgentNotify', 'aiTeamManage']));
    expect(CUSTOM_FORBIDDEN).not.toContain('aiTeamStop');
  });

  // AI-11: the CS inbox caps are ordinary (grantable); only the machine notice is forbidden to custom roles.
  it('gives head office the CS inbox caps and leaves the CS notice to the machine account', () => {
    for (const cap of ['aiCsRead', 'aiCsReply', 'aiCsManage'] as const) {
      expect(can(cap, 'HEAD_OFFICE')).toBe(true);
      expect(can(cap, 'SUPER_ADMIN')).toBe(true);
      expect(can(cap, 'MARKETING')).toBe(false);
      expect(CUSTOM_FORBIDDEN).not.toContain(cap);
    }
    expect(can('aiCsManage', 'DIREKTUR')).toBe(true);
    expect(can('aiCsRead', 'DIREKTUR')).toBe(true);
    expect(can('aiCsReply', 'DIREKTUR')).toBe(false);
    expect(CAPABILITIES.aiCsNotify).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'MARKETING']) expect(can('aiCsNotify', role)).toBe(false);
    expect(CUSTOM_FORBIDDEN).toContain('aiCsNotify');
  });

  it('leaves the money read of the AI web machine account to the machine alone', () => {
    expect(CAPABILITIES.aiReadAgent).toEqual(['SUPER_ADMIN']);
    for (const role of ['HEAD_OFFICE', 'DIREKTUR', 'FINANCE']) expect(can('aiReadAgent', role)).toBe(false);
    expect(CUSTOM_FORBIDDEN).toContain('aiReadAgent');
  });

  // HD-23: Finance approves a bill with one click; n8n only triggers the draft run.
  it('splits the partner bill into read, approve and a machine-only generate', () => {
    expect(CAPABILITIES.partnerBillApprove).toEqual(['FINANCE', 'SUPER_ADMIN']);
    expect(can('partnerBillRead', 'FINANCE')).toBe(true);
    expect(can('partnerBillRead', 'DIREKTUR')).toBe(true);
    expect(can('partnerBillRead', 'MARKETING')).toBe(false);
    expect(can('partnerBillApprove', 'HEAD_OFFICE')).toBe(false);
    expect(CAPABILITIES.partnerBillGenerate).toEqual(['SUPER_ADMIN']);
    // HD-25: the AI web's machine read of open bills is machine-only too.
    expect(CAPABILITIES.partnerBillRemind).toEqual(['SUPER_ADMIN']);
    for (const cap of ['partnerBillApprove', 'partnerBillGenerate', 'partnerBillRemind']) expect(CUSTOM_FORBIDDEN).toContain(cap);
    expect(CUSTOM_FORBIDDEN).not.toContain('partnerBillRead');
  });

  it('lets FINANCE read names and orders without gaining any write beside them', () => {
    expect(can('staffDirectoryFinance', 'FINANCE')).toBe(true);
    expect(can('driverRosterRead', 'FINANCE')).toBe(true);
    expect(can('orderManageRead', 'FINANCE')).toBe(true);
    // ...and not the powers those reads were split off from.
    expect(can('staffDirectory', 'FINANCE')).toBe(false);
    expect(can('driverRoster', 'FINANCE')).toBe(false);
    expect(can('orderQueue', 'FINANCE')).toBe(false);
    // A read is at least as wide as the write it was split from.
    for (const [read, write] of [
      ['staffDirectoryFinance', 'staffDirectory'],
      ['driverRosterRead', 'driverRoster'],
      ['orderManageRead', 'orderQueue'],
    ] as const) {
      for (const w of CAPABILITIES[write]) {
        expect(CAPABILITIES[read]).toContain(w);
      }
    }
  });

  /*
   * Same shape one service over: head office WATCHES the franchise payout queue, finance
   * RELEASES money out of it. `hqPayoutRead` exists for exactly that split, and the
   * per-owner route already carried it — while the network-wide list beside it inherited
   * the release capability and refused head office the same figures.
   */
  it('lets head office read the payout queue without being able to release it', () => {
    expect(can('hqPayoutRead', 'HEAD_OFFICE')).toBe(true);
    expect(can('hqPayoutRead', 'DIREKTUR')).toBe(true);
    expect(can('hqPayout', 'HEAD_OFFICE')).toBe(false);
    // PYO-2: requesting and approving a release are different people's jobs.
    expect(can('hqPayoutApprove', 'FINANCE')).toBe(false);
    expect(can('hqPayoutApprove', 'HEAD_OFFICE')).toBe(false);
    expect(can('hqPayoutApprove', 'DIREKTUR')).toBe(true);
    for (const w of CAPABILITIES.hqPayout) {
      expect(CAPABILITIES.hqPayoutRead).toContain(w);
    }
  });

  /*
   * The same read/write split, applied to the last three money surfaces the HQ console
   * showed to nobody: FINANCE holds these and FINANCE cannot open /hq at all, so the
   * refund queue, the settlement aggregates and the agreed commission percentages were
   * readable by SUPER_ADMIN alone. Reading is now open to the roles that run the network;
   * approving a refund, applying a scheme and settling a payment are untouched.
   */
  it.each([
    ['refundQueueRead', 'refundQueue'],
    ['commissionRead', 'commissionRuns'],
  ] as const)('%s is a superset of its write sibling %s', (read, write) => {
    expect(can(read, 'HEAD_OFFICE')).toBe(true);
    expect(can(read, 'DIREKTUR')).toBe(true);
    expect(can(write, 'HEAD_OFFICE')).toBe(false);
    for (const w of CAPABILITIES[write]) {
      expect(CAPABILITIES[read]).toContain(w);
    }
  });

  it('lets the network read settlement aggregates without settling anything', () => {
    expect(can('settlementRead', 'HEAD_OFFICE')).toBe(true);
    expect(can('settlementRead', 'DIREKTUR')).toBe(true);
    // Settling an individual payment is a depot/finance action and stays that way.
    expect(can('paymentSettle', 'HEAD_OFFICE')).toBe(false);
    expect(can('paymentSettle', 'DIREKTUR')).toBe(false);
  });
});

/*
 * AUTHZ-1. `staffAdmin` is who may invite; this is what they may grant. Head office holds
 * the former, and the invite path used to refuse only CUSTOMER — so the same person could
 * invite their own phone back as a superuser.
 */
describe('canGrantRole', () => {
  // Owner decision 2026-10-14: head office cannot mint more head office.
  it('keeps new head-office accounts to a superuser', () => {
    expect(canGrantRole('HEAD_OFFICE', 'HEAD_OFFICE')).toBe(false);
    expect(canGrantRole(undefined, 'HEAD_OFFICE')).toBe(false);
    expect(canGrantRole('SUPER_ADMIN', 'HEAD_OFFICE')).toBe(true);
  });

  it('keeps the superuser roles to a superuser', () => {
    expect(canGrantRole('HEAD_OFFICE', 'SUPER_ADMIN')).toBe(false);
    expect(canGrantRole('HEAD_OFFICE', 'DIREKTUR')).toBe(false);
    expect(canGrantRole('SUPER_ADMIN', 'SUPER_ADMIN')).toBe(true);
    expect(canGrantRole('SUPER_ADMIN', 'DIREKTUR')).toBe(true);
  });

  /*
   * SEC-AUDIT CORE-1 / XCUT-4. Head office holds `staffAdmin` but not `hqPayout`, `refundIssue`
   * or `hrPayroll`, and inviting its own phone back as FINANCE handed it all three — the first
   * link of a chain that ended in a payout to a bank reference it typed itself.
   */
  it('keeps the money and office roles away from head office', () => {
    for (const target of ['FINANCE', 'HR', 'MARKETING', 'MANAGER'] as const) {
      expect(canGrantRole('HEAD_OFFICE', target)).toBe(false);
      expect(canGrantRole('SUPER_ADMIN', target)).toBe(true);
    }
  });

  /*
   * Owner decision 2026-12-11. A franchise owner runs the depots they own and decides leave and
   * kasbon there. Head office both invites accounts and (depotLifecycle) names the owner of a depot,
   * so it could invite itself, attach itself to a depot and hold those powers. The depot's real owner
   * is untouched by this: they are invited once, by the superuser.
   */
  it('keeps new franchise-owner accounts to a superuser', () => {
    expect(canGrantRole('HEAD_OFFICE', 'FRANCHISE_OWNER')).toBe(false);
    expect(canGrantRole('DIREKTUR', 'FRANCHISE_OWNER')).toBe(false);
    expect(canGrantRole(undefined, 'FRANCHISE_OWNER')).toBe(false);
    expect(canGrantRole('SUPER_ADMIN', 'FRANCHISE_OWNER')).toBe(true);
    expect(grantorsFor('FRANCHISE_OWNER')).toEqual(['SUPER_ADMIN']);
  });

  // Owner decision 2026-12-29: the owner hires and lets go inside the depot, and no higher.
  it('lets a franchise owner grant the two depot roles and nothing else', () => {
    const everyRole = [...new Set<string>(Object.values(CAPABILITIES).flat())];
    const granted = everyRole.filter((r) => canGrantRole('FRANCHISE_OWNER', r));
    expect(granted.sort()).toEqual(['KEPALA_DEPOT', 'STAFF_DEPOT']);
    expect(canGrantRole('FRANCHISE_OWNER', 'C_KASIR')).toBe(false);
  });

  // A promotion up the supervision chain is ordinary HR work (see HR_MANAGED_ROLES).
  it('lets HR promote to MANAGER and nothing above it', () => {
    expect(canGrantRole('HR', 'MANAGER')).toBe(true);
    expect(canGrantRole('HR', 'FINANCE')).toBe(false);
    expect(canGrantRole('HR', 'HR')).toBe(false);
    expect(canGrantRole('HR', 'DIREKTUR')).toBe(false);
  });

  it('leaves the ordinary depot grants alone', () => {
    expect(canGrantRole('HEAD_OFFICE', 'KEPALA_DEPOT')).toBe(true);
    expect(canGrantRole('HEAD_OFFICE', 'STAFF_DEPOT')).toBe(true);
  });

  /*
   * The invariant behind the three cases above, derived from the matrix rather than listed:
   * a role that holds a money capability head office lacks is a way to acquire it, so head
   * office must not be able to grant it. A future matrix edit that hands such a capability to
   * a grantable role fails here, not in the next audit.
   */
  it('lets head office grant no role that holds a money capability head office lacks', () => {
    const money: Capability[] = ['hqPayout', 'commissionRuns', 'refundIssue', 'refundQueue', 'hrPayroll'];
    for (const cap of money) {
      if (can(cap, 'HEAD_OFFICE')) continue;
      for (const role of rolesFor(cap)) {
        if (role === 'SUPER_ADMIN') continue;
        expect({ cap, role, grantable: canGrantRole('HEAD_OFFICE', role) }).toEqual({ cap, role, grantable: false });
      }
    }
  });

  /*
   * SEC-AUDIT CORE-2. An unknown actor is an internal route, and those are bounded by their
   * own allowlists (STAFF_IMPORT_ROLES, HR_MANAGED_ROLES) — so it may grant an unrestricted
   * role, and never a restricted one. MANAGER is restricted now, which is why hr-service has
   * to say who is asking.
   */
  it('lets an unknown actor grant no restricted role', () => {
    expect(canGrantRole(undefined, 'SUPER_ADMIN')).toBe(false);
    expect(canGrantRole(null, 'DIREKTUR')).toBe(false);
    expect(canGrantRole(undefined, 'MANAGER')).toBe(false);
    expect(canGrantRole(undefined, 'FINANCE')).toBe(false);
  });

  it('lets an unknown actor grant an unrestricted role', () => {
    expect(canGrantRole(undefined, 'STAFF_DEPOT')).toBe(true);
    expect(canGrantRole(undefined, 'SUPERVISOR')).toBe(true);
  });

  // The refusal has to say who MAY grant it, and say it from this map rather than a second
  // sentence that can drift from the rule.
  it('names the grantors of a role, restricted or not', () => {
    expect(grantorsFor('MANAGER')).toEqual(['SUPER_ADMIN', 'HR']);
    expect(grantorsFor('FINANCE')).toEqual(['SUPER_ADMIN']);
    expect(grantorsFor('STAFF_DEPOT')).toEqual(['SUPER_ADMIN']);
  });
});

/*
 * A franchise owner runs the depots THEY OWN: orders, stock, the counter, couriers, their
 * customers, the day's close; the manager's decisions over that depot (its terms, the approval
 * queue, purchasing, vouchers); and the people there (leave, kasbon, the roster). Before this the
 * role held only money and read powers, so an owner signed in to a console with nothing to
 * operate - and, being network-wide to the depot scope, could not have been handed any depot
 * power without it reaching every other franchise's depot. The scope half lives in
 * @hydromart/platform (`DEPOT_SCOPED_ROLES`) and depot-service (`HierarchyService`); this is the
 * matrix half. Owner decision 2026-12-11: "operasional + manajer + SDM depot".
 */
describe('FRANCHISE_OWNER runs their own depot', () => {
  const FLOOR: Capability[] = [
    'orderQueue',
    'orderManageRead',
    'orderFulfilment',
    'walkInSale',
    'cashierShift',
    'paymentSettle',
    'paymentRead',
    'depotFinance',
    'inventoryRead',
    'inventoryWrite',
    'meterRead',
    'meterWrite',
    'returnsWrite',
    'tracking',
    'trackingRead',
    'driverRoster',
    'driverRosterRead',
    'courierSettle',
    'depotBroadcast',
    'depotBroadcastRead',
    'depotCrm',
    'depotCrmWrite',
    'depotHuddle',
    'depotHandover',
    'depotMaintenance',
    'incidents',
    'depotDisputes',
    'auditRead',
    'dailyClose',
    'orderReportsDepot',
    'depotOperationalReport',
    'deliveryReports',
    'rewardHandover',
    'waOptInIssue',
    'depotCampaign',
    'churn',
    'opsNotif',
    'depotQualityHoldStart',
    'depotCompliance',
    'qualityHoldOrders',
    'b2bProspectRead',
    'b2bProspectWork',
    'b2bProspectManage',
    'visitRead',
    'visitFollowUp',
  ];
  const MANAGER_DECISIONS: Capability[] = [
    'depotAdmin',
    'settingsRead',
    'approvals',
    'procurement',
    'depotTargets',
    'depotWholesale',
    'depotSubscriptions',
    'voucherRead',
    'voucherWrite',
    'promoRuleRead',
    'promoRuleWrite',
    'resellerView',
    'resellerAdmin',
    'expenseApprove',
  ];
  const PEOPLE: Capability[] = [
    'hrView',
    'leaveApprove',
    'kasbonApprove',
    'staffDirectory',
  ];

  it('holds the depot floor, the manager decisions and the people of its own depots', () => {
    for (const cap of [...FLOOR, ...MANAGER_DECISIONS, ...PEOPLE]) {
      expect({ cap, held: can(cap, 'FRANCHISE_OWNER') }).toEqual({ cap, held: true });
    }
  });

  it('keeps what it already held', () => {
    for (const cap of [
      'franchise',
      'payout',
      'returnsRead',
      'forecast',
      'hrViewOwn',
      'payrollRead',
    ] as const) {
      expect(can(cap, 'FRANCHISE_OWNER')).toBe(true);
    }
  });

  /*
   * What stays out, and why each is out rather than merely not yet asked for:
   * - network-wide (`dashboard`, `orderReports`, `loyalty*`, `catalogWrite`, `pendingApprovals`,
   *   `aiRead`): they read or write what belongs to every franchise, or to head office;
   * - who owns a depot, what it costs and where its approval bar sits (`depotLifecycle`,
   *   `depotCostAdmin`, `approvalThresholdWrite`, `depotQualityHoldEnd`, `priceOverrideDecide`):
   *   these lists reach every depot. At their OWN depot the owner decides (owner, 2026-12-29), and
   *   that is `ownerMoney`, `ownerPrice`, `ownerDepot` and `ownerStaff` below, read beside a depot check;
   * - accounts and the supervision map (`staffAdmin`, `staffDelete`, `hierarchyAdmin`): their
   *   routes act on an account BY ID with no depot fence, so held by an owner they would disable or
   *   move any franchise's staff. Inviting staff needs its own depot-fenced route first;
   * - money out and pay across the network (`hqPayout*`, `refundIssue`, `refundQueue`,
   *   `hrPayroll`, `hrAdmin`); their own depot's refunds and courier pay are `ownerMoney`, its people
   *   are `ownerStaff`;
   * - lookups of a customer by id or phone with no depot fence (`customerNameLookup`,
   *   `customerPhoneLookup`);
   * - borrowing an employee (`employeeAssignRequest`): the request names the person by their
   *   sequential employee code, so it would let an owner probe the whole network's staff, and it moves
   *   someone between legal entities, which is HR's decision and not the owner's.
   */
  it('does not take what is network-wide, ownership, accounts, or money out', () => {
    for (const cap of [
      'dashboard',
      'orderReports',
      'dashboardFinance',
      'orderReportsFinance',
      'loyaltyAdjust',
      'loyaltyRead',
      'catalogWrite',
      'pendingApprovals',
      'aiRead',
      'depotLifecycle',
      'depotCostAdmin',
      'approvalThresholdWrite',
      'depotQualityHoldEnd',
      'priceOverrideDecide',
      'staffAdmin',
      'staffDelete',
      'hierarchyAdmin',
      'accessMatrixWrite',
      'hqPayout',
      'hqPayoutApprove',
      'refundIssue',
      'refundQueue',
      'hrPayroll',
      'hrAdmin',
      'employeeAssign',
      'employeeAssignRequest',
      'customerNameLookup',
      'customerPhoneLookup',
      'b2bProspectExport',
      'b2bProspectImport',
      'b2bProspectReassign',
      'visitConduct',
      'courierDeposit',
      'courierPayout',
      'courierReturn',
    ] as const) {
      expect({ cap, held: can(cap, 'FRANCHISE_OWNER') }).toEqual({ cap, held: false });
    }
  });

  /*
   * XCUT-4. `canGrantRole` keeps head office away from every role holding a money capability it
   * lacks, and FRANCHISE_OWNER is now such a role (RESTRICTED_GRANTS): the superuser alone invites an
   * owner. This holds the other half, that the owner itself holds no money capability head office
   * lacks, so a future loosening of the grant cannot hand one over unnoticed.
   */
  it('holds none of the money capabilities head office lacks', () => {
    for (const cap of [
      'hqPayout',
      'commissionRuns',
      'refundIssue',
      'refundQueue',
      'hrPayroll',
    ] as const) {
      if (can(cap, 'HEAD_OFFICE')) continue;
      expect({ cap, held: can(cap, 'FRANCHISE_OWNER') }).toEqual({ cap, held: false });
    }
  });

  /*
   * Owner decision 2026-12-29: the franchise owner decides at their own depot. The four are read for
   * FRANCHISE_OWNER only, so nobody else may hold one, not even by a custom role.
   */
  it('holds the decisions of its own depot, which are nobody else’s', () => {
    for (const cap of ['ownerMoney', 'ownerPrice', 'ownerDepot', 'ownerStaff'] as const) {
      expect(CAPABILITIES[cap]).toEqual(['FRANCHISE_OWNER', 'SUPER_ADMIN']);
      expect(CUSTOM_FORBIDDEN).toContain(cap);
    }
  });

  /*
   * What the superuser hands over with an owner invite, written down: the capabilities an owner
   * holds that head office does NOT, each one only at the depots the owner owns. Pinned so that
   * adding to the owner is a decision somebody reads here and not a line that slips into a diff.
   */
  it('pins what an owner holds that head office does not', () => {
    const reach = (Object.keys(CAPABILITIES) as Capability[])
      .filter((cap) => can(cap, 'FRANCHISE_OWNER') && !can(cap, 'HEAD_OFFICE'))
      .sort();
    expect(reach).toEqual(
      [
        'approvals',
        'cashierShift',
        'courierSettle',
        'depotAdmin',
        'depotBroadcast',
        'depotBroadcastRead',
        'depotCampaign',
        'depotFinance',
        'depotHandover',
        'depotHuddle',
        'depotMaintenance',
        'depotSubscriptions',
        'depotWholesale',
        'expenseApprove',
        'franchise',
        'hrViewOwn',
        'incidents',
        'inventoryWrite',
        'kasbonApprove',
        'leaveApprove',
        'meterWrite',
        'orderFulfilment',
        'ownerDepot',
        'ownerMoney',
        'ownerPrice',
        'ownerStaff',
        'paymentSettle',
        'payout',
        'procurement',
        'promoRuleWrite',
        'returnsWrite',
        'rewardHandover',
        'tracking',
        'visitFollowUp',
        'voucherWrite',
        'waOptInIssue',
        'walkInSale',
      ].sort(),
    );
  });
});

/*
 * The screen and the server must agree about who may cancel an order.
 *
 * Measured before this was fixed: `tracking` admitted SUPERVISOR and ASSISTANT_SUPERVISOR, so
 * /dashboard/tracking rendered them a cancel button — and `orderFulfilment`, which guards
 * `PATCH /orders/:id/status`, did not, so order-service answered 403 every time. That 403 was
 * then swallowed by delivery-service's fail-open catch, leaving the delivery FAILED, the order
 * alive holding stock, the customer told nothing, and no `order_status_history` row at all.
 *
 * A capability pair that disagrees is not a style question, it is a button that does nothing
 * and says nothing.
 *
 * HOW this actually bites, stated precisely because it is stronger than an assertion: both
 * tuples are `as const`, so `orderFulfilment.includes(role)` type-checks its argument against
 * the literal union. Adding a role to `tracking` that fulfilment does not carry fails to
 * COMPILE — measured, by adding FINANCE to tracking:
 *
 *   TS2345: Argument of type '... | "FINANCE"' is not assignable to parameter of type
 *           '"STAFF_DEPOT" | "KEPALA_DEPOT" | ...'
 *
 * So the drift cannot be committed at all, rather than being caught after the fact. Without
 * this file nothing compares the two tuples, and that is what let them disagree for months.
 */
describe('the cancel button and the cancel route admit the same people', () => {
  it('every role that can reach tracking can also move an order through fulfilment', () => {
    const missing = CAPABILITIES.tracking.filter((role) => !CAPABILITIES.orderFulfilment.includes(role));
    expect(missing).toEqual([]);
  });

  it('and fulfilment is still floor work, not open to everybody', () => {
    // The other direction: widening must not have quietly turned this into a role-free door.
    // STAFF_DEPOT holds fulfilment without holding tracking, which is correct — the counter
    // advances orders it never sees on the tracking map.
    expect(CAPABILITIES.orderFulfilment).toContain('STAFF_DEPOT');
    expect(CAPABILITIES.orderFulfilment).not.toContain('KURIR');
    expect(CAPABILITIES.orderFulfilment).not.toContain('CUSTOMER');
  });
});

/*
 * Dispatch needs the courier list. Found in production 2026-10-20: SUPERVISOR and
 * ASSISTANT_SUPERVISOR held `tracking` (create a delivery) without `driverRosterRead`, so the
 * picker's one request answered 403 and they could never choose a courier. A role that may assign
 * a delivery must be able to see who to assign it to.
 */
describe('assigning a courier and listing couriers admit the same people', () => {
  it('every role that holds tracking can read the courier list', () => {
    const missing = CAPABILITIES.tracking.filter((role) => !CAPABILITIES.driverRosterRead.includes(role));
    expect(missing).toEqual([]);
  });
});

/*
 * `<x>Finance` is `<x>` plus FINANCE on one read route, so FINANCE's own screens stop opening
 * on a permission error without FINANCE being let through the door `<x>` guards. The console
 * gate script treats the two names as equivalent; this is what keeps that honest.
 */
describe('<x>Finance read variants', () => {
  const variants = [
    'dashboardFinance',
    'depotDirectoryFinance',
    'orderReportsFinance',
    'returnsReadFinance',
  ] as const;

  it.each(variants)(
    '%s is exactly its base capability plus FINANCE',
    (variant) => {
      const base = variant.slice(0, -'Finance'.length) as Capability;
      expect([...CAPABILITIES[variant]].sort()).toEqual([...CAPABILITIES[base], 'FINANCE'].sort());
    },
  );

  it('does not let FINANCE through the base door', () => {
    for (const v of variants) {
      const base = v.slice(0, -'Finance'.length) as Capability;
      expect(can(base, 'FINANCE')).toBe(false);
    }
  });
});
