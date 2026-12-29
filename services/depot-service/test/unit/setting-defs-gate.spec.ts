import { SETTING_DEF_BY_KEY } from '../../src/config/setting-defs';

// DEP-31: any depot admin could change the gallon deposit, and a refund then uses the CURRENT
// rate rather than the one the customer paid. Money rates that other roles' decisions hang off
// are head-office decisions, like the approval auto-pass limit.
describe('setting definitions', () => {
  it('only head office may change the gallon deposit rate', () => {
    expect(SETTING_DEF_BY_KEY.gallonDepositIdr?.requires).toBe('approvalThresholdWrite');
  });

  // Owner decision 2026-12-29: the bar is the owner's at their own depot; the deposit is customer money.
  it('opens the auto-pass bar to a franchise owner, and nothing else', () => {
    const opened = Object.values(SETTING_DEF_BY_KEY).filter((d) => d.ownerRequires);
    expect(opened.map((d) => [d.key, d.ownerRequires])).toEqual([['approvalAutoPassIdr', 'ownerMoney']]);
  });

  // Customer self-pickup ("ambil sendiri"): a depot opts in, so the switch is born off, and it
  // is an ordinary per-depot override — not network-only, and not a head-office decision.
  it('ships the pickup switch off, as a plain per-depot 0/1 override', () => {
    const def = SETTING_DEF_BY_KEY.pickupEnabled;
    expect(def).toMatchObject({ type: 'int', min: 0, max: 1, envDefault: 0 });
    expect(def?.label).toBe('Pelanggan boleh ambil sendiri (aplikasi)');
    expect(def?.global).toBeUndefined();
    expect(def?.requires).toBeUndefined();
  });
});
