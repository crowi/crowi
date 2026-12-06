/**
 * `access.self` — the caller's own access overview. Auth: any valid credential with `pages:read` (the umbrella
 * `read` / `write` and `pages:write` imply it); no admin, `profile:read` or `roles:read`. Answers
 * `409 POLICY_MODEL_REQUIRED` while the deployment runs legacy authority. Never changes state.
 */
import { createRoute, z } from '@hono/zod-openapi';

import { AuthenticationRequiredErrorSchema, InternalServerErrorSchema, UserStatusErrorSchema, ValidationErrorSchema } from '../schemas/common';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import { PageAccessErrorSchema } from '../schemas/page-access';
import { SelfAccessQuerySchema, SelfAccessResponseSchema, SelfAccessUnavailableErrorSchema } from '../schemas/self-access';

const json = <T>(schema: T) => ({ 'application/json': { schema } });

export const getMyAccessRoute = createRoute({
  method: 'get',
  path: '/access/me',
  tags: ['access.self'],
  security: [{ bearerAuth: [] }],
  summary: "The caller's Roles, Wiki-default access and readable policy anchors",
  description:
    "Returns the caller's explicit and implicit Roles, the caller's level at the Wiki default (`root`), and one page of the readable Page policies that name the caller or one of the caller's Roles. `bindings[].bindingLevel` is a stored policy level; `accountLevel` is the account's own level; `effectiveLevel` and `operations` apply the credential's scopes. It is not the list of every Page that inherits a policy. Pass `next` as `after` for the following page. `operations` is guidance as of this request; each write still checks authorization itself.",
  request: { query: SelfAccessQuerySchema },
  responses: {
    200: { description: 'One page of the caller’s access overview', content: json(SelfAccessResponseSchema) },
    400: { description: 'VALIDATION_ERROR (unknown query key, malformed after, limit outside 1..200)', content: json(ValidationErrorSchema) },
    401: { description: 'Authentication required', content: json(AuthenticationRequiredErrorSchema) },
    403: {
      description: 'INSUFFICIENT_SCOPE (pages:read) / the account status error',
      content: json(z.union([InsufficientScopeErrorSchema, UserStatusErrorSchema])),
    },
    409: { description: 'POLICY_MODEL_REQUIRED / POLICY_REVISION_STALE', content: json(PageAccessErrorSchema) },
    500: { description: 'Internal server error', content: json(InternalServerErrorSchema) },
    503: { description: 'AUTHORIZATION_UNAVAILABLE', content: json(SelfAccessUnavailableErrorSchema) },
  },
});

export const selfAccessRoutes = { getMyAccessRoute };
