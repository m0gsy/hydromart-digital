import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { firstValueFrom, of, throwError } from 'rxjs';

import { AuditInterceptor } from '../../src/infrastructure/http/audit.interceptor';
import { AuditService } from '../../src/application/services/audit.service';
import { AuditWrite } from '../../src/application/ports/audit.repository';

function ctx(
  method: string,
  path: string,
  body: unknown = null,
  reqBody: unknown = undefined,
  routePath?: string,
): { context: ExecutionContext; handler: CallHandler } {
  const request = {
    method,
    path,
    route: routePath ? { path: routePath } : undefined,
    url: path,
    body: reqBody,
    user: { sub: 'actor-1' },
    headers: { 'x-forwarded-for': '9.9.9.9' },
    socket: { remoteAddress: '127.0.0.1' },
    ip: '127.0.0.1',
  };
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  const handler: CallHandler = { handle: () => of(body) };
  return { context, handler };
}

function build() {
  const recorded: AuditWrite[] = [];
  const audit = {
    record: async (e: AuditWrite) => void recorded.push(e),
    recordFirst: async (e: AuditWrite) => void recorded.push(e),
  } as unknown as AuditService;
  return { interceptor: new AuditInterceptor(audit), recorded, audit };
}

describe('AuditInterceptor', () => {
  it('records a mutating request with entity + entityId from the route', async () => {
    const { interceptor, recorded } = build();
    const { context, handler } = ctx(
      'POST',
      '/api/v1/employees/22222222-2222-2222-2222-222222222222/face/enroll',
    );
    await firstValueFrom(interceptor.intercept(context, handler));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      actorId: 'actor-1',
      action: 'POST',
      entity: 'employees',
      entityId: '22222222-2222-2222-2222-222222222222',
      ip: '9.9.9.9',
    });
  });

  it('writes nothing for the internal routes that change nothing', async () => {
    const { interceptor, recorded } = build();
    for (const path of ['depot-moves/apply-due', 'by-account']) {
      const { context, handler } = ctx('POST', `/api/v1/employees/internal/${path}`, { exists: true });
      await firstValueFrom(interceptor.intercept(context, handler));
    }
    expect(recorded).toEqual([]);
  });

  it('falls back to the response body id when the route has no uuid', async () => {
    const { interceptor, recorded } = build();
    const { context, handler } = ctx('POST', '/api/v1/bonuses', { id: 'b-99' });
    await firstValueFrom(interceptor.intercept(context, handler));
    expect(recorded[0].entity).toBe('bonuses');
    expect(recorded[0].entityId).toBe('b-99');
  });

  // A write straight at the version root names no entity. The row still has to be written
  // — an audit trail with a hole in it is worse than one that says "unknown".
  it('records a path with no entity segment as unknown', async () => {
    const { interceptor, recorded } = build();
    const { context, handler } = ctx('POST', '/api/v1/');
    await firstValueFrom(interceptor.intercept(context, handler));
    expect(recorded[0]).toMatchObject({ entity: 'unknown', entityId: null });
  });

  it('captures the submitted body as `after`, omitting heavy/sensitive keys', async () => {
    const { interceptor, recorded } = build();
    const { context, handler } = ctx('PATCH', '/api/v1/attendance/a1/adjust', null, {
      status: 'LEAVE',
      reason: 'cuti',
      image: 'BIGBASE64',
    });
    await firstValueFrom(interceptor.intercept(context, handler));
    expect(recorded[0].after).toMatchObject({
      status: 'LEAVE',
      reason: 'cuti',
      image: '[omitted]',
    });
  });

  /*
   * HR-2. The row stored the submitted value, so one POST of the employee form put the NIK,
   * the home address, the bank account and the salary into a table nothing ever deleted —
   * and the departed-staff scrub rewrote the employee row while leaving these copies intact.
   */
  it('redacts personal values and keeps the field names', async () => {
    const { interceptor, recorded } = build();
    const { context, handler } = ctx('POST', '/api/v1/employees', null, {
      fullName: 'Budi Santoso',
      nik: '3174010101900001',
      phone: '+628123456789',
      address: 'Jl. Melati 7',
      bankAccount: '1234567890',
      monthlyRate: 5_000_000,
      position: 'Operator',
      depotId: 'd1',
      email: null,
    });
    await firstValueFrom(interceptor.intercept(context, handler));
    expect(recorded[0].after).toEqual({
      fullName: '[redacted]',
      nik: '[redacted]',
      phone: '[redacted]',
      address: '[redacted]',
      bankAccount: '[redacted]',
      monthlyRate: '[redacted]',
      // What the trail is for: which field moved, on which row, by whom.
      position: 'Operator',
      depotId: 'd1',
      // A field that was cleared reads as cleared, not as "[redacted]" hiding a value.
      email: null,
    });
  });

  it('does not record read (GET) requests', async () => {
    const { interceptor, recorded } = build();
    const { context, handler } = ctx('GET', '/api/v1/employees');
    await firstValueFrom(interceptor.intercept(context, handler));
    expect(recorded).toHaveLength(0);
  });

  it('truncates long strings and stringifies non-string values in the body', async () => {
    const { interceptor, recorded } = build();
    const long = 'x'.repeat(600);
    const { context, handler } = ctx('POST', '/api/v1/notes', null, { long, count: 5 });
    await firstValueFrom(interceptor.intercept(context, handler));
    const after = recorded[0].after as Record<string, unknown>;
    expect(after.long).toBe(`${'x'.repeat(500)}…`);
    expect(after.count).toBe(5);
  });

  it('records actorId null when the request has no authenticated user, and null after for an empty body', async () => {
    const { interceptor, recorded } = build();
    const request = {
      method: 'POST',
      path: '/api/v1/ping',
      url: '/api/v1/ping',
      body: {},
      user: undefined,
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
      ip: '127.0.0.1',
    };
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    const handler: CallHandler = { handle: () => of(null) };
    await firstValueFrom(interceptor.intercept(context, handler));
    expect(recorded[0].actorId).toBeNull();
    expect(recorded[0].after).toBeNull();
  });

  /*
   * HR-14 — the action was the bare HTTP verb, so "POST employees" could be a hire, a
   * termination or a salary change; and a request the guard or the service REFUSED left no
   * row at all, which is exactly the attempt an investigation asks about.
   */
  describe('HR-14', () => {
    it('names the action after the route, not just the verb', async () => {
      const { interceptor, recorded } = build();
      const { context, handler } = ctx(
        'POST',
        '/api/v1/payroll/22222222-2222-2222-2222-222222222222/approve',
        null,
        undefined,
        '/api/v1/payroll/:id/approve',
      );
      await firstValueFrom(interceptor.intercept(context, handler));
      expect(recorded[0]!.action).toBe('POST payroll/:id/approve');
    });

    it('records a refused (403) mutation as DENIED and still rethrows', async () => {
      const { interceptor, recorded } = build();
      const { context } = ctx('PATCH', '/api/v1/employees/x', null, { monthlyRate: 1 }, '/api/v1/employees/:id');
      const handler: CallHandler = { handle: () => throwError(() => new ForbiddenException('nope')) };
      await expect(firstValueFrom(interceptor.intercept(context, handler))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      // The pay record is written before it runs (the attempt), then the refusal says it did not happen.
      expect(recorded.map((r) => r.action)).toEqual(['PATCH employees/:id', 'DENIED PATCH employees/:id']);
      expect(recorded[1]).toMatchObject({
        action: 'DENIED PATCH employees/:id',
        actorId: 'actor-1',
        after: { monthlyRate: '[redacted]' },
      });
    });

    it('records 401 as DENIED too', async () => {
      const { interceptor, recorded } = build();
      const { context } = ctx('POST', '/api/v1/bonuses');
      const handler: CallHandler = { handle: () => throwError(() => new UnauthorizedException()) };
      await expect(firstValueFrom(interceptor.intercept(context, handler))).rejects.toBeDefined();
      expect(recorded[0]!.action).toBe('DENIED POST');
    });

    it('does not audit validation or conflict failures: nothing was attempted against anyone', async () => {
      const { interceptor, recorded } = build();
      const { context } = ctx('POST', '/api/v1/bonuses');
      const handler: CallHandler = { handle: () => throwError(() => new BadRequestException('x')) };
      await expect(firstValueFrom(interceptor.intercept(context, handler))).rejects.toBeDefined();
      expect(recorded).toHaveLength(0);
    });

    it('rethrows a non-HTTP error untouched', async () => {
      const { interceptor, recorded } = build();
      const { context } = ctx('POST', '/api/v1/bonuses');
      const boom = new Error('db');
      const handler: CallHandler = { handle: () => throwError(() => boom) };
      await expect(firstValueFrom(interceptor.intercept(context, handler))).rejects.toBe(boom);
      expect(recorded).toHaveLength(0);
    });
  });
});

/*
 * Pay is written first. A payroll run, a kasbon, a bonus or a change to the pay rate must never happen with
 * nobody's name on it; anything else (a leave, an attendance) is recorded after, as before, and never refused.
 */
describe('AuditInterceptor: pay is written before it runs', () => {
  it('writes the row, then runs the handler, and does not write a second row for the same success', async () => {
    const order: string[] = [];
    const recorded: AuditWrite[] = [];
    const audit = {
      recordFirst: async (e: AuditWrite) => {
        order.push('row');
        recorded.push(e);
      },
      record: async (e: AuditWrite) => void recorded.push(e),
    } as unknown as AuditService;
    const interceptor = new AuditInterceptor(audit);
    const { context } = ctx('POST', '/api/v1/payroll/11111111-1111-1111-1111-111111111111/approve', null, { note: 'ok' }, '/api/v1/payroll/:id/approve');
    await firstValueFrom(
      interceptor.intercept(context, {
        handle: () => {
          order.push('handler');
          return of({ id: 'x' });
        },
      }),
    );
    await Promise.resolve();
    expect(order).toEqual(['row', 'handler']);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ action: 'POST payroll/:id/approve', entity: 'payroll' });
  });

  it('refuses the request, with words a person can act on, when the row cannot be saved, and never runs it', async () => {
    const audit = {
      recordFirst: async () => {
        throw new Error('db down');
      },
      record: async () => undefined,
    } as unknown as AuditService;
    const handle = jest.fn(() => of('done'));
    const { context } = ctx('POST', '/api/v1/payroll/generate', null, {}, '/api/v1/payroll/generate');
    const rejection = await firstValueFrom(new AuditInterceptor(audit).intercept(context, { handle })).catch((e) => e);
    expect(rejection).toBeInstanceOf(ServiceUnavailableException);
    expect(String((rejection as ServiceUnavailableException).message)).toContain('Coba lagi sebentar');
    expect(handle).not.toHaveBeenCalled();
  });

  it('writes a pay action after it ran, and never refuses it, while AUDIT_REFUSE_FIRST is off (the break-glass)', async () => {
    const saved = process.env.AUDIT_REFUSE_FIRST;
    process.env.AUDIT_REFUSE_FIRST = 'off';
    try {
      const after: AuditWrite[] = [];
      const audit = {
        recordFirst: async () => {
          throw new Error('must not be asked');
        },
        record: async (e: AuditWrite) => void after.push(e),
      } as unknown as AuditService;
      const { context, handler } = ctx('POST', '/api/v1/payroll/generate', 'done', {}, '/api/v1/payroll/generate');
      await expect(firstValueFrom(new AuditInterceptor(audit).intercept(context, handler))).resolves.toBe('done');
      await Promise.resolve();
      expect(after.map((r) => r.action)).toEqual(['POST payroll/generate']);
    } finally {
      if (saved === undefined) delete process.env.AUDIT_REFUSE_FIRST;
      else process.env.AUDIT_REFUSE_FIRST = saved;
    }
  });

  it('says so in a second row when the pay action failed after its row was written', async () => {
    const { interceptor, recorded } = build();
    const { context } = ctx('POST', '/api/v1/loans', null, { amount: 1 }, '/api/v1/loans');
    await expect(
      firstValueFrom(interceptor.intercept(context, { handle: () => throwError(() => new BadRequestException('x')) })),
    ).rejects.toThrow(BadRequestException);
    await Promise.resolve();
    expect(recorded.map((r) => r.action)).toEqual(['POST loans', 'FAILED POST loans']);
    // The outcome of a pay action is kept as long as the action: the row that says it did not happen matters most.
    expect(recorded[1]).toMatchObject({ longKeep: true });
  });

  it.each([
    ['POST', '/api/v1/leave', '/api/v1/leave'],
    ['POST', '/api/v1/attendance/manual', '/api/v1/attendance/manual'],
    ['POST', '/api/v1/employees/22222222-2222-2222-2222-222222222222/account', '/api/v1/employees/:id/account'],
  ])('does not write %s %s first, and never refuses it', async (method, path, route) => {
    const audit = {
      recordFirst: async () => {
        throw new Error('must not be asked');
      },
      record: async () => undefined,
    } as unknown as AuditService;
    const { context, handler } = ctx(method, path, 'ok', {}, route);
    await expect(firstValueFrom(new AuditInterceptor(audit).intercept(context, handler))).resolves.toBe('ok');
  });
});
