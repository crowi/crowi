import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { readPageListScope } from 'src/service/page-authorization-read';
import type { PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';

export const createPageListReadAuthorizer =
  (crowi: Crowi): PageListReadAuthorizer =>
  ({ actorId, lifecycle }) =>
    readPageListScope(crowi, new Types.ObjectId(actorId), lifecycle);
