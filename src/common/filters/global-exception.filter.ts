import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import { Request, Response } from 'express';
import { PinoLogger } from 'nestjs-pino';
import { AppError } from '../errors/app.error';
import { ErrorCode } from '../errors/error-codes';
import { ProblemDetails } from './problem-details.interface';

type RequestWithId = Request & { id?: unknown };

const TITLES_BY_CODE: Record<ErrorCode, string> = {
  [ErrorCode.AUTH_REQUIRED]: 'Authentication required',
  [ErrorCode.TOKEN_INVALID]: 'Invalid token',
  [ErrorCode.TOKEN_EXPIRED]: 'Token expired',
  [ErrorCode.INVALID_CREDENTIALS]: 'Invalid credentials',
  [ErrorCode.EMAIL_NOT_CONFIRMED]: 'Email not confirmed',
  [ErrorCode.USERNAME_TAKEN]: 'Username already taken',
  [ErrorCode.VALIDATION_ERROR]: 'Validation error',
  [ErrorCode.PROFILE_NOT_FOUND]: 'Profile not found',
  [ErrorCode.RATE_LIMITED]: 'Too many requests',
  [ErrorCode.INTERNAL_ERROR]: 'Internal server error',
  [ErrorCode.PROFILE_SETUP_REQUIRED]: 'Profile setup required',
  [ErrorCode.USERNAME_INVALID]: 'Invalid username',
  [ErrorCode.BIRTH_DATE_INVALID]: 'Invalid birth date',
  [ErrorCode.AGE_REQUIREMENT_NOT_MET]: 'Age requirement not met',
  [ErrorCode.PROFILE_VALIDATION_ERROR]: 'Profile validation error',
  [ErrorCode.AVATAR_INVALID]: 'Invalid avatar',
  [ErrorCode.AVATAR_TOO_LARGE]: 'Avatar too large',
  [ErrorCode.LEISURE_ITEM_NOT_FOUND]: 'Leisure item not found',
  [ErrorCode.LEISURE_ITEM_DETAILS_INVALID]: 'Leisure item details invalid',
  [ErrorCode.LEISURE_PLAN_ENTRY_NOT_FOUND]: 'Leisure plan entry not found',
  [ErrorCode.LEISURE_PLAN_ENTRY_DATE_INVALID]: 'Leisure plan entry date invalid',
  [ErrorCode.LEISURE_PLAN_ENTRY_COMPLETION_NOT_TODAY]: 'Leisure plan entry completion not today',
  [ErrorCode.LEISURE_PLAN_ENTRY_ARCHIVED]: 'Leisure plan entry archived',
  [ErrorCode.LEISURE_NOTE_NOT_FOUND]: 'Leisure note not found',
  [ErrorCode.LEISURE_COLLECTION_NOT_FOUND]: 'Leisure collection not found',
  [ErrorCode.CORS_ORIGIN_FORBIDDEN]: 'Origin not allowed',
  [ErrorCode.FORBIDDEN]: 'Forbidden',
  [ErrorCode.NOT_FOUND]: 'Not found',
  [ErrorCode.PAYLOAD_TOO_LARGE]: 'Payload too large',
  [ErrorCode.SERVICE_UNAVAILABLE]: 'Service unavailable',
};

/** Code for an error that is not an AppError, by its HTTP status. */
const CODES_BY_STATUS: Partial<Record<number, ErrorCode>> = {
  [HttpStatus.UNAUTHORIZED]: ErrorCode.AUTH_REQUIRED,
  [HttpStatus.FORBIDDEN]: ErrorCode.FORBIDDEN,
  [HttpStatus.NOT_FOUND]: ErrorCode.NOT_FOUND,
  [HttpStatus.PAYLOAD_TOO_LARGE]: ErrorCode.PAYLOAD_TOO_LARGE,
  [HttpStatus.TOO_MANY_REQUESTS]: ErrorCode.RATE_LIMITED,
  [HttpStatus.SERVICE_UNAVAILABLE]: ErrorCode.SERVICE_UNAVAILABLE,
};

const GENERIC_INTERNAL_DETAIL = 'An unexpected error occurred.';

/**
 * A client error from Express middleware (body-parser and the
 * http-errors it throws: body too large, malformed JSON...). `expose`
 * is http-errors' own flag for "the message is safe to show the client".
 */
interface ExposedHttpError {
  status: number;
  message: string;
  expose: true;
}

function isExposedClientError(exception: unknown): exception is ExposedHttpError {
  if (typeof exception !== 'object' || exception === null) return false;
  const { status, expose, message } = exception as Record<string, unknown>;
  return (
    expose === true &&
    typeof message === 'string' &&
    typeof status === 'number' &&
    status >= 400 &&
    status < 500
  );
}

/**
 * Translates every thrown error into a Problem-Details-shaped response.
 * Never forwards stack traces, SQL, Supabase internals, or environment
 * details to the client - unexpected errors are logged server-side and
 * reduced to a generic INTERNAL_ERROR for the caller.
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: PinoLogger) {
    this.logger.setContext(GlobalExceptionFilter.name);
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<RequestWithId>();
    const requestId = this.extractRequestId(request);

    const { status, code, detail, extra } = this.resolve(exception);

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error({ err: exception, requestId }, 'Unhandled exception');
    }

    const problem: ProblemDetails = {
      type: `https://docs.kokyu.app/errors/${code}`,
      title: TITLES_BY_CODE[code],
      status,
      code,
      detail,
      instance: request.url,
      requestId,
      ...extra,
    };

    response.status(status).json(problem);
  }

  private extractRequestId(request: RequestWithId): string {
    return typeof request.id === 'string' || typeof request.id === 'number'
      ? String(request.id)
      : '';
  }

  private resolve(exception: unknown): {
    status: HttpStatus;
    code: ErrorCode;
    detail: string;
    extra?: Record<string, unknown>;
  } {
    if (exception instanceof AppError) {
      return {
        status: exception.status,
        code: exception.code,
        detail: exception.message,
        extra: exception.extra,
      };
    }

    if (exception instanceof HttpException) {
      const status: HttpStatus = exception.getStatus();
      const response = exception.getResponse();
      const detail =
        typeof response === 'string'
          ? response
          : ((response as { message?: string | string[] }).message ?? exception.message);
      return this.byStatus(status, Array.isArray(detail) ? detail.join(', ') : detail);
    }

    if (isExposedClientError(exception)) {
      return this.byStatus(exception.status, exception.message);
    }

    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      detail: GENERIC_INTERNAL_DETAIL,
    };
  }

  /**
   * Picks the code for a status that did not come with one (anything but
   * an AppError). Other 4xx stay VALIDATION_ERROR, as before; other 5xx
   * become INTERNAL_ERROR, and their message is not forwarded.
   */
  private byStatus(
    status: number,
    detail: string,
  ): { status: number; code: ErrorCode; detail: string } {
    const code = CODES_BY_STATUS[status];
    if (code) return { status, code, detail };

    if (status >= 500) {
      return { status, code: ErrorCode.INTERNAL_ERROR, detail: GENERIC_INTERNAL_DETAIL };
    }

    return { status, code: ErrorCode.VALIDATION_ERROR, detail };
  }
}
