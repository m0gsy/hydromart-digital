import type { NextFunction, Request, Response } from 'express';

import { otpTier } from '../../src/gateway.setup';

const REGISTER = '/auth/api/v1/auth/register';

/*
 * AUTH-1. The OTP tier is a bucket of `otpLimit` spent over `otpWindowSeconds`: with the defaults
 * 20 an hour, one more code every 180 seconds once the burst is gone. It used to borrow the
 * general limiter's 60 seconds, which is one SMS every 3 seconds for as long as a script ran.
 *
 * Time is injected, for the reason token-bucket.spec.ts gives: refill is a function of elapsed
 * time, and an HTTP test of it races the machine it runs on.
 */
describe('otpTier', () => {
  const call = (mw: ReturnType<typeof otpTier>, path = REGISTER, ip = '198.51.100.1') => {
    let status = 0;
    let passed = false;
    const req = { ip, path } as unknown as Request;
    const res = {
      setHeader: () => undefined,
      status: (s: number) => {
        status = s;
        return res;
      },
      json: () => res,
    } as unknown as Response;
    mw(req, res, (() => {
      passed = true;
    }) as NextFunction);
    return { passed, status };
  };

  it('refills one code per window / limit — 180 s at 20 an hour — and not one per 3 s', () => {
    let clock = 0;
    const mw = otpTier({ otpLimit: 20, otpWindowSeconds: 3600 }, () => clock);
    for (let i = 0; i < 20; i += 1) expect(call(mw).passed).toBe(true);
    const refused = call(mw);
    expect(refused.passed).toBe(false);
    expect(refused.status).toBe(429);

    // On the old 60 s refill a code was due after 3 s and the whole 20 were back after a minute.
    clock = 3_000;
    expect(call(mw).passed).toBe(false);
    clock = 179_000;
    expect(call(mw).passed).toBe(false);

    // A millisecond of margin either side of the 180 s mark: a fraction of a token is not a code.
    clock = 180_001;
    expect(call(mw).passed).toBe(true);
    expect(call(mw).passed).toBe(false);
  });

  it('never banks more than the limit, however long the address was quiet', () => {
    let clock = 0;
    const mw = otpTier({ otpLimit: 3, otpWindowSeconds: 3600 }, () => clock);
    expect(call(mw).passed).toBe(true); // the address is known to the bucket from here on
    clock = 24 * 3_600_000;
    for (let i = 0; i < 3; i += 1) expect(call(mw).passed).toBe(true);
    expect(call(mw).passed).toBe(false);
  });

  it('spends the window it is given, whatever the general limiter runs on', () => {
    let clock = 0;
    const mw = otpTier({ otpLimit: 2, otpWindowSeconds: 10 }, () => clock);
    call(mw);
    call(mw);
    expect(call(mw).passed).toBe(false);
    clock = 5_001; // 10 s / 2 codes
    expect(call(mw).passed).toBe(true);
  });

  it('charges the address, so another address starts with its full allowance', () => {
    const mw = otpTier({ otpLimit: 1, otpWindowSeconds: 3600 }, () => 0);
    expect(call(mw, REGISTER, '198.51.100.1').passed).toBe(true);
    expect(call(mw, REGISTER, '198.51.100.1').passed).toBe(false);
    expect(call(mw, REGISTER, '198.51.100.2').passed).toBe(true);
  });

  it('spends nothing on a route that sends no SMS', () => {
    const mw = otpTier({ otpLimit: 1, otpWindowSeconds: 3600 }, () => 0);
    for (let i = 0; i < 3; i += 1) {
      expect(call(mw, '/auth/api/v1/auth/otp/verify').passed).toBe(true);
    }
    expect(call(mw).passed).toBe(true);
  });

  it('runs on the real clock when none is injected', () => {
    const mw = otpTier({ otpLimit: 1, otpWindowSeconds: 3600 });
    expect(call(mw).passed).toBe(true);
    expect(call(mw).passed).toBe(false);
  });
});
