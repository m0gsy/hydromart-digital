import { envValidationSchema } from '../../src/config/env.validation';

// INV-2: how old a stock hold must be before the sweep may ask whether its order exists. The hold
// is taken just BEFORE the order row is written, so a threshold of zero would read a checkout that
// is still in flight as "no such order" and release the stock it has just taken.
describe('DEPOT_HOLD_RECONCILE_MINUTES (INV-2)', () => {
  const validate = (env: Record<string, string>) =>
    envValidationSchema.validate(env, { abortEarly: false, allowUnknown: true });
  const complained = (env: Record<string, string>): string[] =>
    (validate(env).error?.details ?? []).map((d) => String(d.path[0]));

  it('defaults to 60 minutes', () => {
    expect(validate({}).value.DEPOT_HOLD_RECONCILE_MINUTES).toBe(60);
    expect(complained({})).not.toContain('DEPOT_HOLD_RECONCILE_MINUTES');
  });

  it('reads the number out of the environment, which hands it over as text', () => {
    expect(validate({ DEPOT_HOLD_RECONCILE_MINUTES: '120' }).value.DEPOT_HOLD_RECONCILE_MINUTES).toBe(
      120,
    );
  });

  it.each(['10', '1440'])('accepts the bound %s', (minutes) => {
    expect(complained({ DEPOT_HOLD_RECONCILE_MINUTES: minutes })).not.toContain(
      'DEPOT_HOLD_RECONCILE_MINUTES',
    );
  });

  it.each(['0', '9', '-5', '1441', '1.5', 'soon'])('refuses %s', (minutes) => {
    expect(complained({ DEPOT_HOLD_RECONCILE_MINUTES: minutes })).toContain(
      'DEPOT_HOLD_RECONCILE_MINUTES',
    );
  });
});
