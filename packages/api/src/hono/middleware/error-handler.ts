/**
 * Top-level Hono `onError` handler. Surfaces uncaught throws as a generic
 * 500 matching `InternalServerErrorSchema`. Per-handler 4xx mappings stay
 * in the handlers themselves (see discovery doc §7); this hook is the
 * safety net. The one exception is a 400 `HTTPException`: hono's request
 * validator throws it for a body it cannot read, before `defaultHook` runs.
 *
 * RFC-0025 §9 Phase 2 — the record this handler emits runs inside the
 * request-scope ALS continuation (`hono/middleware/request-scope.ts`),
 * so it carries the same request ID as the response-start record the
 * request-scope middleware emits for the resulting status-500 response.
 */
import type { InternalServerErrorSchema, ValidationErrorSchema } from '@crowi/api-contract';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { createLogger } from 'src/util/logger';
import type { z } from 'zod';

type InternalServerError = z.infer<typeof InternalServerErrorSchema>;
type ValidationError = z.infer<typeof ValidationErrorSchema>;

const logger = createLogger('crowi:hono:onError');

const INTERNAL_ERROR_BODY: InternalServerError = {
  error: {
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
  },
};

const toResponse = (err: Error, c: Context): Response => {
  if (err instanceof HTTPException && err.status === 400) {
    const body: ValidationError = { error: { code: 'VALIDATION_ERROR', message: err.message } };
    return c.json(body, 400);
  }
  logger.error('unhandled error in Hono handler', err);
  return c.json(INTERNAL_ERROR_BODY, 500);
};

export const honoOnError = (err: Error, c: Context): Response => {
  const res = toResponse(err, c);
  // `createSecurityHeaders` sets this after `await next()`, which a throw skips
  // — and it cannot be recovered with a `finally` there either, because this
  // error response is only constructed after that middleware has unwound. So
  // the error path sets it itself, keeping the header genuinely app-wide.
  res.headers.set('X-Content-Type-Options', 'nosniff');
  return res;
};
