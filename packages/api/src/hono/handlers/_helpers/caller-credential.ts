import type { Context } from 'hono';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import type { CrowiHonoBindings } from '../../app';

/** The credential this request authenticated with, for projecting the caller's access. Never a stored profile. */
export const callerCredentialOf = (c: Context<CrowiHonoBindings>): CallerAccessCredential => ({
  kind: c.get('authContext').kind,
  scopes: c.get('authScopes'),
});
