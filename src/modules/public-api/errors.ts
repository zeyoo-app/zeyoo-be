import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * An Open API error with a machine-readable `code`, in the same body shape every other
 * error uses (AllExceptionsFilter). Integrators branch on the code, not the message.
 */
export class ApiError extends HttpException {
  constructor(status: HttpStatus, code: string, message: string, extra: object = {}) {
    super({ statusCode: status, code, message, ...extra }, status);
  }
}

export const apiErrors = {
  invalidKey: (): ApiError =>
    new ApiError(
      HttpStatus.UNAUTHORIZED,
      'INVALID_API_KEY',
      'Send a valid API key as "Authorization: Bearer zk_live_...".',
    ),
  insufficientScope: (scopes: string[]): ApiError =>
    new ApiError(
      HttpStatus.FORBIDDEN,
      'INSUFFICIENT_SCOPE',
      `This API key needs the scope(s): ${scopes.join(', ')}.`,
    ),
  writeAccessRequired: (): ApiError =>
    new ApiError(
      HttpStatus.FORBIDDEN,
      'API_WRITE_ACCESS_REQUIRED',
      'Write and review scopes are not enabled for this organization. Contact Zeyoo to turn on API write access.',
    ),
  rateLimited: (retryAfterSeconds: number): ApiError =>
    new ApiError(
      HttpStatus.TOO_MANY_REQUESTS,
      'RATE_LIMITED',
      'Too many requests for this API key. Wait and try again.',
      { retryAfterSeconds },
    ),
  notFound: (what: string): ApiError =>
    new ApiError(HttpStatus.NOT_FOUND, 'NOT_FOUND', `${what} not found.`),
  idempotencyKeyReused: (): ApiError =>
    new ApiError(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different request.',
    ),
  idempotencyInProgress: (): ApiError =>
    new ApiError(
      HttpStatus.CONFLICT,
      'IDEMPOTENCY_REQUEST_IN_PROGRESS',
      'A request with this Idempotency-Key is still being processed. Retry shortly.',
    ),
};
