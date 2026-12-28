import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

import {
  alertServerError,
  isMalformedId,
  redactLogText,
  redactUrl,
  requestId,
} from '@hydromart/platform';

import { DomainError } from '../../domain/errors/domain-error';

interface ErrorBody {
  statusCode: number;
  code: string;
  message: string | string[];
  /** Only from a domain error that carries some (see DomainError.details). */
  details?: Record<string, unknown>;
  timestamp: string;
  path: string;
  /** On a 5xx only: the request's id, for the screen to show and the log line to match. */
  errorId?: string;
}

/**
 * Translates every thrown error into a consistent JSON envelope and standard HTTP
 * status (PRD §21). Domain errors carry their own status + machine-readable code;
 * validation/HTTP errors are passed through; anything else is a masked 500.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const body = this.toErrorBody(exception, request.url);

    const switchedOff = exception instanceof DomainError && exception.switchedOff === true;
    if (body.statusCode >= HttpStatus.INTERNAL_SERVER_ERROR && !switchedOff) {
      const errorId = requestId(request);
      body.errorId = errorId;
      this.logger.error(
        `Unhandled error ${errorId} on ${request.method} ${redactUrl(request.url)}: ${redactLogText(
          String((exception as Error)?.stack ?? exception),
        )}`,
      );
      alertServerError({
        method: request.method,
        path: request.url,
        status: body.statusCode,
        exception,
        errorId,
      });
    }

    response.status(body.statusCode).json(body);
  }

  private toErrorBody(exception: unknown, path: string): ErrorBody {
    const timestamp = new Date().toISOString();

    if (exception instanceof DomainError) {
      return {
        statusCode: exception.status,
        code: exception.code,
        message: exception.message,
        ...(exception.details ? { details: exception.details } : {}),
        timestamp,
        path,
      };
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const res = exception.getResponse();
      const message =
        typeof res === 'string'
          ? res
          : ((res as { message?: string | string[] }).message ?? exception.message);
      return {
        statusCode: status,
        code: this.httpErrorCode(status),
        message,
        timestamp,
        path,
      };
    }

    if (isMalformedId(exception)) {
      this.logger.warn(`Malformed id on ${redactUrl(path)}`);
      return {
        statusCode: HttpStatus.BAD_REQUEST,
        code: 'VALIDATION_ERROR',
        message: 'An id in this request is not valid.',
        timestamp,
        path,
      };
    }

    return {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred.',
      timestamp,
      path,
    };
  }

  private httpErrorCode(status: number): string {
    switch (status) {
      case HttpStatus.BAD_REQUEST:
        return 'VALIDATION_ERROR';
      case HttpStatus.UNAUTHORIZED:
        return 'UNAUTHORIZED';
      case HttpStatus.FORBIDDEN:
        return 'FORBIDDEN';
      case HttpStatus.NOT_FOUND:
        return 'NOT_FOUND';
      case HttpStatus.TOO_MANY_REQUESTS:
        return 'RATE_LIMITED';
      // FTR-008: these three used to fall through to HTTP_ERROR. The status never changes.
      case HttpStatus.CONFLICT:
        return 'CONFLICT';
      case HttpStatus.UNPROCESSABLE_ENTITY:
        return 'UNPROCESSABLE';
      case HttpStatus.SERVICE_UNAVAILABLE:
        return 'SERVICE_UNAVAILABLE';
      default:
        return 'HTTP_ERROR';
    }
  }
}
