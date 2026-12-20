import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { ModelAccessHandle } from 'src/service/page-authorization-evaluator';
import { readCallerAccessForPages } from 'src/service/page-authorization-read';
import {
  classifyPageReadError,
  type PageReadAuthorizer,
  type PageViewReadInput,
  type PageViewReadScope,
  type ReadPageViewCallerAccess,
} from 'src/service/page-read-authorizer';
import type { MongoosePageViewStorage } from 'src/repository/mongoose/page-repository';

export type PageReadAuthorizers = Readonly<{
  /** The by-id gate every related read (viewers, watch state, likers, comments) goes through. */
  authorizeRelated: PageReadAuthorizer;
  /** The direct view of one Page by id or path (and version): on allow, a scope only this factory's storage can read. */
  authorizeView: PageReadAuthorizer<PageViewReadScope, PageViewReadInput>;
  /** The caller's access to the Page a view scope allowed, under the snapshot that authorized it. */
  readCallerAccess: ReadPageViewCallerAccess;
}>;

/**
 * The decision, populate and error mapping all stay in the Page model's direct reads (`findPageByIdAndGrantedUser` for
 * a related read, `locatePageForRead` / `authorizeLocatedPageRead` for a view); this only classifies what they throw.
 */
export const createPageReadAuthorizer = (crowi: Crowi, viewStorage: MongoosePageViewStorage): PageReadAuthorizers => {
  const Page = crowi.model('Page');

  const authorizeRelated: PageReadAuthorizer = async ({ pageId, actorId, deniedRead }) => {
    try {
      const page = await Page.findPageByIdAndGrantedUser(pageId, { _id: new Types.ObjectId(actorId) }, deniedRead === undefined ? {} : { deniedRead });
      return { kind: 'allowed', pageId: page._id.toHexString() };
    } catch (err) {
      const refusal = classifyPageReadError(err);
      if (refusal === null) throw err;
      return { kind: refusal };
    }
  };

  const authorizeView: PageReadAuthorizer<PageViewReadScope, PageViewReadInput> = async ({ target, actorId, deniedRead }) => {
    try {
      const located = await viewStorage.locate(target);
      if (located === null) return { kind: 'hidden' };
      // The snapshot that authorizes the body also decides the access flags, so the read keeps it.
      let handle: ModelAccessHandle | undefined;
      // eslint-disable-next-line no-restricted-syntax -- this adapter is the one place a located row is authorized; the decision stays in the model
      const authorized = await Page.authorizeLocatedPageRead(
        located,
        { _id: new Types.ObjectId(actorId) },
        { deniedRead, onAuthorized: (captured) => void (handle = captured ?? undefined) },
      );
      const scope = Object.freeze({ kind: 'allowed' as const, pageId: located.page._id.toHexString() });
      viewStorage.remember(scope, { authorized, actorId, handle, completed: false });
      return scope;
    } catch (err) {
      const refusal = classifyPageReadError(err);
      if (refusal === null) throw err;
      return { kind: refusal };
    }
  };

  const readCallerAccess: ReadPageViewCallerAccess = async (scope, credential) => {
    const record = viewStorage.get(scope);
    if (!record.completed || !record.page) return null;
    const accessById = await readCallerAccessForPages(crowi, [record.page], new Types.ObjectId(record.actorId), credential, undefined, record.handle);
    return accessById.get(record.page._id.toHexString()) ?? null;
  };

  return { authorizeRelated, authorizeView, readCallerAccess };
};
