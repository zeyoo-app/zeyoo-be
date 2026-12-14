import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  HttpStatus,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { Response } from 'express';
import { catchError, from, mergeMap, Observable, of, throwError } from 'rxjs';
import { IdempotencyService, MAX_IDEMPOTENCY_KEY_LENGTH } from '../services/idempotency.service';
import { ApiRequest } from './api-key-context';

const HEADER = 'idempotency-key';

/**
 * Makes an Open API POST safe to retry: with an Idempotency-Key header the first
 * response is stored for 24 hours and replayed (with "Idempotent-Replayed: true") for
 * the same key, so a retried call never creates a second campaign. Runs after
 * ApiKeyGuard, so keys are per API key.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<ApiRequest>();
    const response = context.switchToHttp().getResponse<Response>();
    const header = request.headers[HEADER];
    if (request.method !== 'POST' || header === undefined || !request.apiKey) {
      return next.handle();
    }
    const key = (Array.isArray(header) ? header[0] : header).trim();
    if (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new BadRequestException(
        `Idempotency-Key must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`,
      );
    }
    const status =
      this.reflector.get<number | undefined>(HTTP_CODE_METADATA, context.getHandler()) ??
      HttpStatus.CREATED;
    const apiKeyId = request.apiKey.apiKeyId;

    return from(
      this.idempotency.claim(apiKeyId, key, {
        method: request.method,
        path: request.path,
        body: request.body as unknown,
      }),
    ).pipe(
      mergeMap((claim) => {
        if (claim.kind === 'replay') {
          response.setHeader('Idempotent-Replayed', 'true');
          return of(claim.body);
        }
        return next.handle().pipe(
          mergeMap((body: unknown) =>
            from(this.idempotency.complete(claim.id, status, body)).pipe(mergeMap(() => of(body))),
          ),
          catchError((error: unknown) =>
            from(this.idempotency.release(claim.id)).pipe(mergeMap(() => throwError(() => error))),
          ),
        );
      }),
    );
  }
}
