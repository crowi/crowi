/**
 * `OpenAPIHono` defaultHook — runs whenever request validation fails
 * (zod parse error on `params`, `query`, `headers`, `body`, or `cookies`).
 *
 * Emits the `ValidationErrorSchema` wire shape with `details = error.flatten()`
 * (= `{ fieldErrors, formErrors }`) so the web client can mark form inputs
 * uniformly.
 *
 * The admin app / mail settings routes answer `{ bodyResult: { issues, name } }`
 * instead, by passing `bodyResultHook` as the third argument of `.openapi()`.
 */
import type { AppSettingsValidationError, ValidationErrorSchema } from '@crowi/api-contract';
import type { Context } from 'hono';
import type { ZodError, z } from 'zod';

type ValidationError = z.infer<typeof ValidationErrorSchema>;

interface ValidationHookResult {
  success: boolean;
  error?: ZodError;
}

export const defaultHook = (result: ValidationHookResult, c: Context): Response | undefined => {
  if (result.success) return;
  const body: ValidationError = {
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details: result.error?.flatten(),
    },
  };
  return c.json(body, 400);
};

/**
 * Keeps each issue's full path (`['app', 'title']`), which `flatten()` cuts to
 * its first key, so the settings forms can mark the nested field.
 *
 * Must be passed as the third argument of `.openapi()`: a `hook` on the
 * `createRoute` definition is silently ignored.
 */
export const bodyResultHook = (result: ValidationHookResult, c: Context) => {
  if (result.success) return;
  const body: AppSettingsValidationError = {
    bodyResult: {
      issues: (result.error?.issues ?? []).map((issue) => ({
        path: issue.path.map((key) => (typeof key === 'symbol' ? String(key) : key)),
        message: issue.message,
      })),
      name: 'ZodError',
    },
  };
  return c.json(body, 400);
};
