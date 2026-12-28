import {
  ArgumentsHost,
  BadRequestException,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
} from '@nestjs/common';

import { DomainError, HTTP_STATUS } from '../domain/domain-error';
import { AllExceptionsFilter } from './all-exceptions.filter';
import * as alerter from './error-alerter';

class OutOfStockError extends DomainError {
  readonly code = 'OUT_OF_STOCK';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Stok galon habis.');
  }
}

class WithDetailsError extends DomainError {
  readonly code = 'WITH_DETAILS';
  readonly status = HTTP_STATUS.UNPROCESSABLE;
  readonly details = { items: ['a'], code: 'IGNORED' };
  constructor() {
    super('x');
  }
}

function hostFor(url = '/api/v1/orders', method = 'POST') {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
      getRequest: () => ({ url, method }),
    }),
  } as unknown as ArgumentsHost;
  return { host, status, json, body: () => json.mock.calls[0][0] as Record<string, unknown> };
}

describe('AllExceptionsFilter', () => {
  const filter = new AllExceptionsFilter();

  beforeEach(() => {
    jest.spyOn(filter['logger'], 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('passes a domain error through with its own status and code', () => {
    const { host, status, body } = hostFor();
    filter.catch(new OutOfStockError(), host);
    expect(status).toHaveBeenCalledWith(409);
    expect(body()).toMatchObject({
      statusCode: 409,
      code: 'OUT_OF_STOCK',
      message: 'Stok galon habis.',
      path: '/api/v1/orders',
    });
  });

  it('adds the details of a domain error to the body without overriding code or status', () => {
    const { host, body } = hostFor();
    filter.catch(new WithDetailsError(), host);
    expect(body()).toMatchObject({ statusCode: 422, code: 'WITH_DETAILS', items: ['a'] });
    expect(body()).toMatchObject({ message: 'x', path: '/api/v1/orders' });
    expect(typeof body().timestamp).toBe('string');
  });

  it('never lets details override status, code, message, timestamp or path', () => {
    class Hostile extends DomainError {
      readonly code = 'REAL';
      readonly status = HTTP_STATUS.CONFLICT;
      readonly details = { statusCode: 200, code: 'FAKE', message: 'fake', timestamp: 'fake', path: '/fake' };
      constructor() {
        super('real');
      }
    }
    const { host, body } = hostFor();
    filter.catch(new Hostile(), host);
    expect(body()).toMatchObject({ statusCode: 409, code: 'REAL', message: 'real', path: '/api/v1/orders' });
    expect(body().timestamp).not.toBe('fake');
  });

  it('keeps the validation message array from a Nest HttpException', () => {
    const { host, body } = hostFor();
    filter.catch(new BadRequestException(['phone must be a string']), host);
    expect(body()).toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: ['phone must be a string'],
    });
  });

  it('handles an HttpException whose response is a bare string', () => {
    const { host, body } = hostFor();
    filter.catch(new HttpException('teapot', HttpStatus.I_AM_A_TEAPOT), host);
    expect(body()).toMatchObject({ statusCode: 418, code: 'HTTP_ERROR', message: 'teapot' });
  });

  it.each([
    [HttpStatus.UNAUTHORIZED, 'UNAUTHORIZED'],
    [HttpStatus.FORBIDDEN, 'FORBIDDEN'],
    [HttpStatus.NOT_FOUND, 'NOT_FOUND'],
    [HttpStatus.TOO_MANY_REQUESTS, 'RATE_LIMITED'],
    // FTR-008: a conflict, an unprocessable body and an unavailable dependency used to read as
    // the same opaque HTTP_ERROR, so a client could only tell them apart by the number.
    [HttpStatus.CONFLICT, 'CONFLICT'],
    [HttpStatus.UNPROCESSABLE_ENTITY, 'UNPROCESSABLE'],
    [HttpStatus.SERVICE_UNAVAILABLE, 'SERVICE_UNAVAILABLE'],
    [HttpStatus.BAD_GATEWAY, 'HTTP_ERROR'],
  ])('maps HTTP %i to code %s', (httpStatus, code) => {
    const { host, body } = hostFor();
    filter.catch(new HttpException('x', httpStatus), host);
    expect(body()).toMatchObject({ code });
  });

  // The masking is the point: an unexpected error must not leak a stack, a driver
  // message, or a query to the caller. It goes to the log, never to the response.
  it('masks an unknown error as a generic 500 and logs it', () => {
    const { host, status, body } = hostFor('/api/v1/boom', 'GET');
    filter.catch(new Error('connect ECONNREFUSED 10.0.0.5:5432'), host);
    expect(status).toHaveBeenCalledWith(500);
    expect(body()).toMatchObject({ statusCode: 500, code: 'INTERNAL_ERROR' });
    expect(JSON.stringify(body())).not.toContain('ECONNREFUSED');
    expect(filter['logger'].error).toHaveBeenCalled();
  });

  // 2026-11-27: every enrolment hr refused while NEO was down paged on its own.
  it('a 5xx reported once elsewhere keeps its status and message but is neither paged nor stack-logged', () => {
    const alert = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    const warn = jest.spyOn(filter['logger'], 'warn').mockImplementation(() => undefined);
    const { host, status, body } = hostFor('/api/v1/attendance/me/face/enroll');
    const down = Object.assign(new ServiceUnavailableException('NEO sedang gangguan'), {
      reportedElsewhere: true,
    });

    filter.catch(down, host);

    expect(status).toHaveBeenCalledWith(503);
    expect(body()).toMatchObject({ statusCode: 503, message: 'NEO sedang gangguan' });
    expect(alert).not.toHaveBeenCalled();
    expect(filter['logger'].error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'POST /api/v1/attendance/me/face/enroll answered 503: NEO sedang gangguan',
    );

    // Without the marker the same 503 still pages.
    filter.catch(new ServiceUnavailableException('NEO_FR_TOKEN belum diset'), hostFor().host);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it.each(['Request aborted', 'Request closed'])(
    'answers 400, and pages nobody, when an upload is hung up (%s)',
    (message) => {
      const alert = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
      const { host, status, body } = hostFor('/api/v1/driver/deliveries/uploads');

      filter.catch(new Error(message), host);

      expect(status).toHaveBeenCalledWith(400);
      expect(body()).toMatchObject({ code: 'REQUEST_ABORTED' });
      expect(alert).not.toHaveBeenCalled();
    },
  );

  it('masks a thrown non-Error too', () => {
    const { host, body } = hostFor();
    filter.catch('just a string', host);
    expect(body()).toMatchObject({ statusCode: 500, code: 'INTERNAL_ERROR' });
  });

  // F-030: "gagal bayar" used to be matched to the log by guessing from the clock.
  it('gives a 5xx an id that is in the answer, the log line and the alert, and a 4xx none', () => {
    const alerted = jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
    const { host, body } = hostFor('/api/v1/customers?phone=081234567890', 'GET');
    filter.catch(new Error('boom'), host);
    const { errorId } = body() as { errorId: string };
    expect(errorId).toMatch(/^[0-9a-f-]{36}$/);
    const line = String((filter['logger'].error as jest.Mock).mock.calls[0][0]);
    expect(line).toContain(`Unhandled error ${errorId} on GET`);
    expect(line).not.toContain('081234567890');
    expect(alerted).toHaveBeenCalledWith(expect.objectContaining({ errorId }));

    const refused = hostFor();
    filter.catch(new OutOfStockError(), refused.host);
    expect(refused.body()).not.toHaveProperty('errorId');
  });

  // F-008: `products/batch?ids=abc` was a 500 and a page, for anybody who typed it.
  describe('an id that is not a UUID', () => {
    const prismaError = (code: string, message: string, meta?: object) =>
      Object.assign(new Error(message), { name: 'PrismaClientKnownRequestError', code, meta });

    it.each([
      [
        'a typed query',
        prismaError('P2023', 'Inconsistent column data: Error creating UUID, invalid character'),
      ],
      [
        'a raw query',
        prismaError('P2010', 'Raw query failed', {
          code: '22P02',
          message: 'invalid input syntax for type uuid: "abc"',
        }),
      ],
    ])('answers 400 from %s, and pages nobody', (_kind, error) => {
      const alerted = jest.spyOn(alerter, 'alertServerError');
      jest.spyOn(filter['logger'], 'warn').mockImplementation(() => undefined);
      const { host, status, body } = hostFor();
      filter.catch(error, host);
      expect(status).toHaveBeenCalledWith(400);
      expect(body()).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(alerted).not.toHaveBeenCalled();
    });

    it('leaves a damaged row a 500: that is ours to fix', () => {
      jest.spyOn(alerter, 'alertServerError').mockImplementation(() => undefined);
      const { host, status } = hostFor();
      filter.catch(prismaError('P2023', 'Inconsistent column data: Could not convert'), host);
      expect(status).toHaveBeenCalledWith(500);
    });
  });

  describe('a number too large for its column', () => {
    const prisma = (code: string, meta?: Record<string, unknown>) =>
      Object.assign(new Error('Invalid `prisma.$queryRaw()` invocation'), {
        name: 'PrismaClientKnownRequestError',
        code,
        meta,
      });

    it.each([
      ['raw query (P2010 + 22003)', prisma('P2010', { code: '22003', message: 'integer out of range' })],
      ['typed query (P2020)', prisma('P2020')],
      ['past 64 bits (P2033)', prisma('P2033')],
      ['bare driver error', Object.assign(new Error('integer out of range'), { code: '22003' })],
    ])('answers 422 NUMBER_OUT_OF_RANGE for a %s', (_label, err) => {
      const warn = jest.spyOn(filter['logger'], 'warn').mockImplementation(() => undefined);
      const { host, status, body } = hostFor('/api/v1/depots/d1/inventory');
      filter.catch(err, host);
      expect(status).toHaveBeenCalledWith(422);
      expect(body()).toMatchObject({ statusCode: 422, code: 'NUMBER_OUT_OF_RANGE' });
      expect(warn).toHaveBeenCalled();
      expect(filter['logger'].error).not.toHaveBeenCalled();
    });

    it('leaves any other raw-query failure a 500', () => {
      const { host, status } = hostFor();
      filter.catch(prisma('P2010', { code: '42P01' }), host);
      expect(status).toHaveBeenCalledWith(500);
    });
  });
});
