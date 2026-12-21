import { listMembersRoute, type ListUsersResponse } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { ListMembers } from 'src/service/member-list';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';

import { INTERNAL_ERROR_BODY } from './_helpers/errors';
import { handleMemberList } from './member-list';

const debug = Debug('crowi:hono:handlers:user');

export const registerMemberListRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi, listMembers: ListMembers) => {
  // The member directory lives at the plural `/users`, which the `/user/*` auth of `registerUserRoutes` does not cover.
  app.use('/users', createJwtAuth(crowi));
  // RFC-0010 — the member directory is profile:read.
  applyScope(app, listMembersRoute, 'profile:read');

  return app.openapi(listMembersRoute, async (c) => {
    const input = c.req.valid('query');

    debug('listMembers called with:', { q: input.q, limit: input.limit, offset: input.offset });

    try {
      const body = await handleMemberList(input, listMembers);
      return c.json(body as ListUsersResponse, 200);
    } catch (err) {
      const error = err as Error;
      debug('Error listing members:', error.message, error.stack);
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });
};
