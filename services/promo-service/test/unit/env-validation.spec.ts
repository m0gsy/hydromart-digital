import { envValidationSchema } from '../../src/config/env.validation';

const base = {
  PROMO_DATABASE_URL: 'postgresql://u:p@localhost:5432/promo',
  JWT_ACCESS_SECRET: 'j'.repeat(40),
  ORDER_SERVICE_URL: 'http://order:3004',
};

describe('promo-service env validation: AUTH_SERVICE_URL (audit trail target)', () => {
  it('accepts blank (recording off) and a URL outside production', () => {
    expect(envValidationSchema.validate({ ...base, AUTH_SERVICE_URL: '' }).error).toBeUndefined();
    expect(envValidationSchema.validate(base).value.AUTH_SERVICE_URL).toBe('');
    expect(
      envValidationSchema.validate({ ...base, AUTH_SERVICE_URL: 'http://auth:3001' }).error,
    ).toBeUndefined();
  });

  it('rejects something that is not a URL', () => {
    expect(envValidationSchema.validate({ ...base, AUTH_SERVICE_URL: 'nope' }).error).toBeDefined();
  });
});
