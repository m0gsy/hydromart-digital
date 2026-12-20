import { envValidationSchema } from '../../src/config/env.validation';

// Every upstream URL is required; nothing else in the schema is.
const UPSTREAMS = Object.fromEntries(
  [
    'AUTH',
    'CUSTOMER',
    'PRODUCT',
    'ORDER',
    'PAYMENT',
    'DELIVERY',
    'DEPOT',
    'DASHBOARD',
    'LOYALTY',
    'PROMO',
    'REFERRAL',
    'CRM',
    'RECOMMENDATION',
    'FORECAST',
    'PAYOUT',
    'ADMIN',
    'HR',
  ].map((name) => [`${name}_SERVICE_URL`, `http://${name.toLowerCase()}:1`]),
);

function validate(env: Record<string, string> = {}) {
  return envValidationSchema.validate({ ...UPSTREAMS, ...env }, { abortEarly: false });
}

/*
 * AUTH-1. The OTP tier refilled over RATE_LIMIT_TTL_SECONDS (a minute), so its 20 meant a paid
 * SMS every 3 seconds. It has a window of its own, an hour unless somebody says otherwise.
 */
describe('gateway env validation — the OTP window', () => {
  it('defaults to an hour, and leaves the general limiter on its minute', () => {
    const { error, value } = validate();
    expect(error).toBeUndefined();
    expect(value.RATE_LIMIT_OTP_WINDOW_SECONDS).toBe(3600);
    expect(value.RATE_LIMIT_TTL_SECONDS).toBe(60);
    expect(value.RATE_LIMIT_OTP_MAX).toBe(20);
  });

  it('takes an override, as a number', () => {
    const { error, value } = validate({ RATE_LIMIT_OTP_WINDOW_SECONDS: '600' });
    expect(error).toBeUndefined();
    expect(value.RATE_LIMIT_OTP_WINDOW_SECONDS).toBe(600);
  });

  it.each(['0', '-60', '1.5', 'hour'])('refuses %s, since it is a divisor', (bad) => {
    const { error } = validate({ RATE_LIMIT_OTP_WINDOW_SECONDS: bad });
    expect(error?.message).toContain('RATE_LIMIT_OTP_WINDOW_SECONDS');
  });
});
