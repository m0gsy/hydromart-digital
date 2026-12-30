import {
  AdminNotificationPrefService,
  DEPOT_EVENT_IDS,
  PUSH_TOGGLE_IDS,
} from '../../src/application/services/admin-notification-pref.service';
import { InMemoryAdminNotificationPrefRepository } from '../support/fakes';

describe('AdminNotificationPrefService', () => {
  let repo: InMemoryAdminNotificationPrefRepository;
  let service: AdminNotificationPrefService;

  beforeEach(() => {
    repo = new InMemoryAdminNotificationPrefRepository();
    service = new AdminNotificationPrefService(repo);
  });

  it('returns the canonical event list with defaults when unset', async () => {
    const prefs = await service.get('acc-1');
    expect(prefs.channels.map((c) => c.id).slice(0, 11)).toEqual([
      'criticalSla',
      'newFranchiseApp',
      'morningSummary',
      'aiAccessRequest',
      'salesWeekly',
      'aiAgent',
      'aiLead',
      'aiCs',
      'payoutPending',
      'systemIncident',
      'dailyDigest',
    ]);
    expect(prefs.channels.find((c) => c.id === 'dailyDigest')).toMatchObject({
      push: false,
      email: true,
    });
    // AI-9: the Direksi morning summary is on for push and email, and WhatsApp waits for Meta.
    expect(prefs.channels.find((c) => c.id === 'morningSummary')).toEqual({
      id: 'morningSummary',
      push: true,
      email: true,
      wa: false,
    });
  });

  it('persists a saved channel change and reads it back', async () => {
    await service.save('acc-1', [{ id: 'criticalSla', push: false, email: false, wa: true }]);
    const prefs = await service.get('acc-1');
    expect(prefs.channels.find((c) => c.id === 'criticalSla')).toMatchObject({
      push: false,
      email: false,
      wa: true,
    });
    // Unset events still fall back to defaults.
    expect(prefs.channels.find((c) => c.id === 'systemIncident')).toMatchObject({
      push: true,
      email: true,
      wa: true,
    });
  });

  it('drops unknown event ids on save', async () => {
    await service.save('acc-1', [{ id: 'bogus', push: true, email: true, wa: true }]);
    const prefs = await service.get('acc-1');
    expect(prefs.channels.some((c) => c.id === 'bogus')).toBe(false);
    expect(prefs.channels).toHaveLength(19);
  });

  it('serves the depot event list in DEPOT scope, with its own defaults', async () => {
    const prefs = await service.get('acc-1', 'DEPOT');
    expect(prefs.channels.map((c) => c.id)).toEqual([
      'newOrder',
      'lowStock',
      'courierFail',
      'approval',
      'dailySummary',
      'maintenanceDue',
      'visitFinding',
    ]);
    // An operator is on the floor, not in an inbox.
    expect(prefs.channels.find((c) => c.id === 'newOrder')).toMatchObject({
      push: true,
      email: false,
      wa: false,
    });
    // The sales updates and the morning recap are on unless somebody opts out.
    expect(prefs.channels.find((c) => c.id === 'dailySummary')).toMatchObject({
      push: true,
      email: false,
      wa: false,
    });
  });

  it('serves both lists in ALL scope', async () => {
    const prefs = await service.get('acc-1', 'ALL');
    expect(prefs.channels).toHaveLength(19);
  });

  /*
   * The reason save is a merge and not a replace: the depot screens post three ids, and a
   * blind replace would delete the HQ prefs of anybody holding both lists.
   */
  it('a depot save leaves the same account HQ prefs untouched', async () => {
    await service.save(
      'acc-1',
      [{ id: 'criticalSla', push: false, email: false, wa: false }],
      'ALL',
    );
    await service.save('acc-1', [{ id: 'newOrder', push: false, email: true, wa: false }], 'DEPOT');

    const hq = await service.get('acc-1', 'ALL');
    expect(hq.channels.find((c) => c.id === 'criticalSla')).toMatchObject({
      push: false,
      email: false,
      wa: false,
    });
    const depot = await service.get('acc-1', 'DEPOT');
    expect(depot.channels.find((c) => c.id === 'newOrder')).toMatchObject({
      push: false,
      email: true,
      wa: false,
    });
  });

  it('a DEPOT save cannot write an HQ event', async () => {
    await service.save(
      'acc-1',
      [{ id: 'criticalSla', push: false, email: false, wa: false }],
      'DEPOT',
    );
    const all = await service.get('acc-1');
    expect(all.channels.find((c) => c.id === 'criticalSla')).toMatchObject({ push: true });
  });

  it('keeps prefs isolated per account', async () => {
    await service.save('acc-1', [{ id: 'criticalSla', push: false, email: false, wa: false }]);
    const other = await service.get('acc-2');
    expect(other.channels.find((c) => c.id === 'criticalSla')).toMatchObject({
      push: true,
      email: true,
    });
  });

  describe('pushDisabledFor', () => {
    const off = { push: false, email: false, wa: false };

    it('names the accounts that switched push off for the toggle', async () => {
      await service.save('acc-1', [{ id: 'newOrder', ...off }], 'DEPOT');
      await service.save('acc-2', [{ id: 'newOrder', push: true, email: false, wa: false }], 'DEPOT');
      expect(await service.pushDisabledFor(['acc-1', 'acc-2', 'acc-3'], 'newOrder')).toEqual(['acc-1']);
    });

    it('treats an account that never saved anything as the toggle default, not as off', async () => {
      // Every depot toggle defaults to push ON, the daily summary included.
      expect(await service.pushDisabledFor(['acc-9'], 'newOrder')).toEqual([]);
      expect(await service.pushDisabledFor(['acc-9'], 'dailySummary')).toEqual([]);
    });

    it('a saved row for another toggle does not change this one', async () => {
      await service.save('acc-1', [{ id: 'lowStock', ...off }], 'DEPOT');
      expect(await service.pushDisabledFor(['acc-1'], 'newOrder')).toEqual([]);
      expect(await service.pushDisabledFor(['acc-1'], 'lowStock')).toEqual(['acc-1']);
    });

    it('answers nothing for a toggle with no push behind it', async () => {
      await service.save('acc-1', [{ id: 'criticalSla', ...off }]);
      expect(await service.pushDisabledFor(['acc-1'], 'criticalSla')).toEqual([]);
      expect(await service.pushDisabledFor(['acc-1'], 'nonsense')).toEqual([]);
    });

    // AI-5: "Lamaran waralaba baru" on /hq/profile is the one HQ switch crm pushes for.
    it('answers the HQ "new franchise application" switch, which defaults to push on', async () => {
      await service.save('acc-1', [{ id: 'newFranchiseApp', ...off }]);
      expect(await service.pushDisabledFor(['acc-1', 'acc-2'], 'newFranchiseApp')).toEqual(['acc-1']);
      expect(PUSH_TOGGLE_IDS).toEqual([...DEPOT_EVENT_IDS, 'newFranchiseApp', 'morningSummary', 'aiAccessRequest', 'salesWeekly', 'aiAgent', 'aiLead', 'aiCs', 'closingDigest']);
    });

    // HD-15B: an HQ account (ALL scope) with no saved row resolves the depot-list toggle by its default (push + email on); a saved off wins.
    it('resolves visitFinding for HQ accounts too, from the depot defaults', async () => {
      expect(await service.pushDisabledFor(['hq-1'], 'visitFinding')).toEqual([]);
      expect(await service.emailOnFor(['hq-1'], 'visitFinding')).toEqual(['hq-1']);
      await service.save('hq-1', [{ id: 'visitFinding', push: false, email: false, wa: false }], 'ALL');
      expect(await service.pushDisabledFor(['hq-1'], 'visitFinding')).toEqual(['hq-1']);
      expect(await service.emailOnFor(['hq-1'], 'visitFinding')).toEqual([]);
    });

    // HD-15: the depot heads get the maintenance reminder, so their own screen must save its switch.
    it('lets a depot account save the maintenance-due switch, push and email, on by default', async () => {
      expect((await service.get('acc-1', 'DEPOT')).channels.find((c) => c.id === 'maintenanceDue')).toEqual({
        id: 'maintenanceDue',
        push: true,
        email: true,
        wa: false,
      });
      const saved = await service.save('acc-1', [{ id: 'maintenanceDue', push: false, email: false, wa: false }], 'DEPOT');
      expect(saved.channels.find((c) => c.id === 'maintenanceDue')).toMatchObject({ push: false, email: false });
      expect(await service.pushDisabledFor(['acc-1'], 'maintenanceDue')).toEqual(['acc-1']);
      expect(await service.emailOnFor(['acc-1'], 'maintenanceDue')).toEqual([]);
    });

    // The first switch that starts off: an account nobody touched must not get twenty depots a night.
    it('keeps closingDigest off for everybody who has not turned it on', async () => {
      await service.save('hq-on', [{ id: 'closingDigest', push: true, email: false, wa: false }]);
      await service.save('hq-other', [{ id: 'criticalSla', push: true, email: true, wa: false }]);
      expect(await service.pushDisabledFor(['hq-on', 'hq-other', 'hq-none'], 'closingDigest')).toEqual([
        'hq-other',
        'hq-none',
      ]);
      expect((await service.get('hq-none')).channels.find((c) => c.id === 'closingDigest')).toEqual({
        id: 'closingDigest',
        push: false,
        email: false,
        wa: false,
      });
      // It is head office's switch: a depot console neither lists nor saves it.
      expect((await service.get('hq-none', 'DEPOT')).channels.map((c) => c.id)).not.toContain('closingDigest');
    });

    it('asks for no accounts without touching the store', async () => {
      const spy = jest.spyOn(repo, 'getMany');
      expect(await service.pushDisabledFor([], 'newOrder')).toEqual([]);
      expect(spy).toHaveBeenCalledWith([]);
    });
  });

  /*
   * The email channel (owner rule 24 Nov 2026) asks this before writing to anyone. Saving the
   * /hq/profile checkbox is the same PUT as before; what changed is that something reads it.
   */
  describe('emailOnFor', () => {
    it('has "Lamaran waralaba baru" email on by default, and off once the person saves it off', async () => {
      expect(await service.emailOnFor(['acc-1', 'acc-2'], 'newFranchiseApp')).toEqual(['acc-1', 'acc-2']);
      await service.save('acc-1', [{ id: 'newFranchiseApp', push: true, email: false, wa: false }]);
      expect((await service.get('acc-1')).channels.find((c) => c.id === 'newFranchiseApp')).toMatchObject({
        push: true,
        email: false,
      });
      expect(await service.emailOnFor(['acc-1', 'acc-2'], 'newFranchiseApp')).toEqual(['acc-2']);
    });

    it('reads the email column, not the push one', async () => {
      await service.save('acc-1', [{ id: 'newFranchiseApp', push: false, email: true, wa: false }]);
      expect(await service.emailOnFor(['acc-1'], 'newFranchiseApp')).toEqual(['acc-1']);
      expect(await service.pushDisabledFor(['acc-1'], 'newFranchiseApp')).toEqual(['acc-1']);
    });

    it("follows each switch's own default, and answers nobody for an unknown one", async () => {
      // A depot day defaults to push only.
      expect(await service.emailOnFor(['acc-1'], 'newOrder')).toEqual([]);
      expect(await service.emailOnFor(['acc-1'], 'nonsense')).toEqual([]);
    });
  });
});
