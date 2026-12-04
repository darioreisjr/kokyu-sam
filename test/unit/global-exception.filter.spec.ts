import {
  ArgumentsHost,
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { describe, expect, it, vi } from 'vitest';
import { GlobalExceptionFilter } from '../../src/common/filters/global-exception.filter';
import {
  AuthRequiredError,
  InternalError,
  ProfileSetupRequiredError,
} from '../../src/common/errors/app.error';
import { ErrorCode } from '../../src/common/errors/error-codes';

function buildHost(request: Record<string, unknown>) {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const response = { status };

  const host = {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ArgumentsHost;

  return { host, status, json };
}

function buildLogger() {
  return { setContext: vi.fn(), error: vi.fn() } as unknown as ConstructorParameters<
    typeof GlobalExceptionFilter
  >[0];
}

describe('GlobalExceptionFilter', () => {
  it('maps an AppError to its own status/code/message', () => {
    const logger = buildLogger();
    const filter = new GlobalExceptionFilter(logger);
    const { host, status, json } = buildHost({ id: 'req-1', url: '/api/v1/me' });

    filter.catch(new AuthRequiredError(), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.AUTH_REQUIRED,
        requestId: 'req-1',
        instance: '/api/v1/me',
      }),
    );
  });

  it('maps a NestJS HttpException to VALIDATION_ERROR by default', () => {
    const logger = buildLogger();
    const filter = new GlobalExceptionFilter(logger);
    const { host, status, json } = buildHost({ id: 'req-2', url: '/api/v1/me' });

    filter.catch(new BadRequestException('email: Invalid email'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR, detail: 'email: Invalid email' }),
    );
  });

  it.each([
    [new UnauthorizedException(), HttpStatus.UNAUTHORIZED, ErrorCode.AUTH_REQUIRED],
    [new ForbiddenException(), HttpStatus.FORBIDDEN, ErrorCode.FORBIDDEN],
    [new NotFoundException('Cannot GET /api/v1/nope'), HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND],
    [new PayloadTooLargeException(), HttpStatus.PAYLOAD_TOO_LARGE, ErrorCode.PAYLOAD_TOO_LARGE],
    [new ThrottlerException(), HttpStatus.TOO_MANY_REQUESTS, ErrorCode.RATE_LIMITED],
    [
      new ServiceUnavailableException(),
      HttpStatus.SERVICE_UNAVAILABLE,
      ErrorCode.SERVICE_UNAVAILABLE,
    ],
    [
      new UnprocessableEntityException(),
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.VALIDATION_ERROR,
    ],
    [new ConflictException(), HttpStatus.CONFLICT, ErrorCode.VALIDATION_ERROR],
  ])('maps %o to its status and code', (exception, expectedStatus, expectedCode) => {
    const filter = new GlobalExceptionFilter(buildLogger());
    const { host, status, json } = buildHost({ id: 'req-s', url: '/api/v1/x' });

    filter.catch(exception, host);

    expect(status).toHaveBeenCalledWith(expectedStatus);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: expectedStatus,
        code: expectedCode,
        type: `https://docs.kokyu.app/errors/${expectedCode}`,
      }),
    );
  });

  it('answers a route that does not exist with 404 NOT_FOUND, not VALIDATION_ERROR', () => {
    const filter = new GlobalExceptionFilter(buildLogger());
    const { host, json } = buildHost({ id: 'req-404', url: '/api/v1/nope' });

    filter.catch(new NotFoundException('Cannot GET /api/v1/nope'), host);

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.NOT_FOUND,
        title: 'Not found',
        detail: 'Cannot GET /api/v1/nope',
      }),
    );
  });

  it('does not forward the message of a 5xx HttpException', () => {
    const logger = buildLogger();
    const filter = new GlobalExceptionFilter(logger);
    const { host, status, json } = buildHost({ id: 'req-5xx', url: '/api/v1/x' });

    filter.catch(new BadGatewayException('upstream db at 10.0.0.5 refused'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_GATEWAY);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.INTERNAL_ERROR,
        detail: 'An unexpected error occurred.',
      }),
    );
    expect((logger as unknown as { error: ReturnType<typeof vi.fn> }).error).toHaveBeenCalled();
  });

  it('maps a body-parser "entity too large" error to 413 PAYLOAD_TOO_LARGE without logging it as a server error', () => {
    const logger = buildLogger();
    const filter = new GlobalExceptionFilter(logger);
    const { host, status, json } = buildHost({ id: 'req-413', url: '/api/v1/leisure/items' });
    // What body-parser passes to next(): an http-errors instance, not an HttpException.
    const bodyParserError = Object.assign(new Error('request entity too large'), {
      status: 413,
      statusCode: 413,
      expose: true,
      type: 'entity.too.large',
    });

    filter.catch(bodyParserError, host);

    expect(status).toHaveBeenCalledWith(HttpStatus.PAYLOAD_TOO_LARGE);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.PAYLOAD_TOO_LARGE,
        detail: 'request entity too large',
      }),
    );
    expect((logger as unknown as { error: ReturnType<typeof vi.fn> }).error).not.toHaveBeenCalled();
  });

  it.each([
    ['not marked as exposed', { status: 400, expose: false }],
    ['a 5xx, even if marked as exposed', { status: 502, expose: true }],
  ])('keeps a status-carrying error %s as a generic 500', (_label, props) => {
    const filter = new GlobalExceptionFilter(buildLogger());
    const { host, status, json } = buildHost({ id: 'req-x', url: '/api/v1/x' });

    filter.catch(Object.assign(new Error('internal detail'), props), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.INTERNAL_ERROR,
        detail: 'An unexpected error occurred.',
      }),
    );
  });

  it('reduces an unknown thrown value to a generic INTERNAL_ERROR and logs it server-side', () => {
    const logger = buildLogger();
    const filter = new GlobalExceptionFilter(logger);
    const { host, status, json } = buildHost({ id: 'req-3', url: '/api/v1/me' });

    filter.catch(new Error('a raw SQL error message leaked from a driver'), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.INTERNAL_ERROR,
        detail: 'An unexpected error occurred.',
      }),
    );
    expect((logger as unknown as { error: ReturnType<typeof vi.fn> }).error).toHaveBeenCalled();
  });

  it('merges an AppError.extra payload (e.g. redirectTo) as RFC 7807 extension members', () => {
    const logger = buildLogger();
    const filter = new GlobalExceptionFilter(logger);
    const { host, status, json } = buildHost({ id: 'req-4', url: '/api/v1/missions' });

    filter.catch(new ProfileSetupRequiredError(), host);

    expect(status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ErrorCode.PROFILE_SETUP_REQUIRED,
        redirectTo: '/perfil/completar',
      }),
    );
  });

  it('falls back to an empty requestId when the request has none', () => {
    const logger = buildLogger();
    const filter = new GlobalExceptionFilter(logger);
    const { host, json } = buildHost({ url: '/api/v1/me' });

    filter.catch(new InternalError(), host);

    expect(json).toHaveBeenCalledWith(expect.objectContaining({ requestId: '' }));
  });
});
