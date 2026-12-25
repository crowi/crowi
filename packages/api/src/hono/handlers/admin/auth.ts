/**
 * The admin-only guard on everything under `/admin/auth/*`. It has no route of its own; the
 * `admin.auth-providers` and test sign-in handlers rely on it, so it must be registered before them.
 */
import type Crowi from 'src/crowi';

import type { CrowiRouteApp } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';

export const registerAdminAuthRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  app.use('/admin/auth/*', createJwtAdminRequired(crowi));
  return app;
};
