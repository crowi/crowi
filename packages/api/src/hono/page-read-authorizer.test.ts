import type { Types } from 'mongoose';

import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  clearCollections,
  collectionOf,
  hexOf,
  insertRawPage,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';

import { createMongoosePageRepository } from 'src/repository/mongoose/page-repository';

import { createPageReadAuthorizer } from './page-read-authorizer';

const GRANT_PUBLIC = 1;
const GRANT_OWNER = 4;
const everyoneId = async (): Promise<Types.ObjectId> => (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;

describe('createPageReadAuthorizer', () => {
  let authorizers: ReturnType<typeof createPageReadAuthorizer>;
  let repository: ReturnType<typeof createMongoosePageRepository>;
  let authorize: ReturnType<typeof createPageReadAuthorizer>['authorizeRelated'];
  let actor: { _id: Types.ObjectId };
  let owner: { _id: Types.ObjectId };

  beforeAll(() => {
    repository = createMongoosePageRepository(crowi.model('Page'));
    authorizers = createPageReadAuthorizer(crowi, repository.viewStorage, repository.mutationStorage);
    authorize = authorizers.authorizeRelated;
  });

  beforeEach(async () => {
    actor = await makeUser(crowi);
    owner = await makeUser(crowi);
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    jest.restoreAllMocks();
    await clearCollections('pages', 'userauthorizationstates', 'rolememberships', 'pagelinkclaims');
    await resetNonRootPolicies();
  });

  const read = (pageId: Types.ObjectId | string, deniedRead?: 'forbidden') =>
    authorize({ pageId: typeof pageId === 'string' ? pageId : hexOf(pageId), actorId: hexOf(actor._id), ...(deniedRead ? { deniedRead } : {}) });

  describe('legacy authority', () => {
    it('allows a readable page and answers its id as hex, with or without deniedRead', async () => {
      const page = await insertRawPage({ status: 'published', grant: GRANT_PUBLIC, creator: owner._id });
      expect(await read(page)).toEqual({ kind: 'allowed', pageId: hexOf(page) });
      expect(await read(page, 'forbidden')).toEqual({ kind: 'allowed', pageId: hexOf(page) });
    });

    it("answers forbidden for a permission refusal and hidden for a missing page or someone else's draft", async () => {
      const ownerOnly = await insertRawPage({ status: 'published', grant: GRANT_OWNER, creator: owner._id });
      const draft = await insertRawPage({ status: 'draft', grant: GRANT_PUBLIC, creator: owner._id });
      for (const deniedRead of [undefined, 'forbidden' as const]) {
        expect(await read(ownerOnly, deniedRead)).toEqual({ kind: 'forbidden' });
        expect(await read(draft, deniedRead)).toEqual({ kind: 'hidden' });
        expect(await read(newId(), deniedRead)).toEqual({ kind: 'hidden' });
      }
    });
  });

  describe('model authority', () => {
    beforeEach(() => setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 }));

    it('allows a page whose policy gives the actor read', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', owner._id, 'manage')]);
      const page = await pageUnder(head, { creator: owner._id });
      expect(await read(page)).toEqual({ kind: 'allowed', pageId: hexOf(page) });
      expect(await read(page, 'forbidden')).toEqual({ kind: 'allowed', pageId: hexOf(page) });
    });

    it('hides a refused published page unless the caller asks for forbidden, and still hides drafts and missing pages then', async () => {
      const head = await publishPolicy(crowi, [binding('user', owner._id, 'manage')]);
      const refused = await pageUnder(head, { creator: owner._id });
      const draft = await pageUnder(head, { status: 'draft', creator: owner._id });
      expect(await read(refused)).toEqual({ kind: 'hidden' });
      expect(await read(refused, 'forbidden')).toEqual({ kind: 'forbidden' });
      expect(await read(draft, 'forbidden')).toEqual({ kind: 'hidden' });
      expect(await read(newId(), 'forbidden')).toEqual({ kind: 'hidden' });
    });
  });

  describe('classification of what the model throws', () => {
    const spyOnRead = (failure: unknown) => jest.spyOn(crowi.model('Page'), 'findPageByIdAndGrantedUser').mockRejectedValueOnce(failure as never);

    it('maps the grant error to forbidden and both not-found shapes to hidden', async () => {
      const id = hexOf(newId());
      spyOnRead(new Error('Page is not granted for the user'));
      expect(await read(id)).toEqual({ kind: 'forbidden' });
      spyOnRead(new Error('Page not found'));
      expect(await read(id)).toEqual({ kind: 'hidden' });
      spyOnRead(Object.assign(new Error('gone'), { name: 'Crowi:Page:NotFound' }));
      expect(await read(id)).toEqual({ kind: 'hidden' });
    });

    it('rejects with anything else instead of answering', async () => {
      const failure = new Error('connection lost');
      spyOnRead(failure);
      await expect(read(hexOf(newId()))).rejects.toBe(failure);
    });

    it('calls the authorized read once with the id, the actor and only the option it was given', async () => {
      const page = await insertRawPage({ status: 'published', grant: GRANT_PUBLIC, creator: owner._id });
      const spy = jest.spyOn(crowi.model('Page'), 'findPageByIdAndGrantedUser');
      await read(page);
      await read(page, 'forbidden');
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy.mock.calls[0]).toEqual([hexOf(page), { _id: actor._id }, {}]);
      expect(spy.mock.calls[1]).toEqual([hexOf(page), { _id: actor._id }, { deniedRead: 'forbidden' }]);
    });
  });

  describe('authorizeView', () => {
    const view = (target: Parameters<typeof authorizers.authorizeView>[0]['target']) =>
      authorizers.authorizeView({ target, actorId: hexOf(actor._id), deniedRead: 'forbidden' });
    const byId = (pageId: Types.ObjectId | string) => ({ kind: 'id', pageId: typeof pageId === 'string' ? pageId : hexOf(pageId) }) as const;

    it('answers the same as the related read for an id, a path and a missing page', async () => {
      const readable = await insertRawPage({ status: 'published', grant: GRANT_PUBLIC, creator: owner._id, path: '/view/readable' });
      const ownerOnly = await insertRawPage({ status: 'published', grant: GRANT_OWNER, creator: owner._id, path: '/view/owner-only' });
      const draft = await insertRawPage({ status: 'draft', grant: GRANT_PUBLIC, creator: owner._id, path: '/view/draft' });

      expect(await view(byId(readable))).toEqual({ kind: 'allowed', pageId: hexOf(readable) });
      expect(await view({ kind: 'path', path: '/view/readable', revisionId: null })).toEqual({ kind: 'allowed', pageId: hexOf(readable) });
      expect(await view(byId(ownerOnly))).toEqual({ kind: 'forbidden' });
      expect(await view({ kind: 'path', path: '/view/owner-only', revisionId: null })).toEqual({ kind: 'forbidden' });
      expect(await view(byId(draft))).toEqual({ kind: 'hidden' });
      expect(await view(byId(newId()))).toEqual({ kind: 'hidden' });
      expect(await view({ kind: 'path', path: '/view/none', revisionId: null })).toEqual({ kind: 'hidden' });
    });

    it('rejects with a failure it cannot classify, such as a malformed id', async () => {
      await expect(view(byId('not-an-object-id'))).rejects.toThrow();
    });

    it('issues a frozen scope that only this storage can read, and reads access only after the row was read', async () => {
      const page = await insertRawPage({ status: 'published', grant: GRANT_PUBLIC, creator: owner._id });
      const scope = await view(byId(page));
      if (scope.kind !== 'allowed') throw new Error('expected allowed');
      expect(Object.isFrozen(scope)).toBe(true);

      const credential = { kind: 'web', scopes: new Set<string>() } as const;
      expect(await authorizers.readCallerAccess(scope, credential)).toBeNull();
      const row = await repository.findView(scope);
      expect(row?.id).toBe(hexOf(page));

      const otherStorage = createMongoosePageRepository(crowi.model('Page')).viewStorage;
      expect(() => otherStorage.get(scope)).toThrow();
      await expect(createMongoosePageRepository(crowi.model('Page')).findView(scope)).rejects.toThrow();
    });

    it('answers the access of the same page under legacy authority as null once read', async () => {
      const page = await insertRawPage({ status: 'published', grant: GRANT_PUBLIC, creator: owner._id });
      const scope = await view(byId(page));
      if (scope.kind !== 'allowed') throw new Error('expected allowed');
      await repository.findView(scope);
      expect(await authorizers.readCallerAccess(scope, { kind: 'web', scopes: new Set<string>() })).toBeNull();
    });
  });
  describe('mutation scope', () => {
    const mutate = (pageId: Types.ObjectId | string) =>
      authorizers.authorizeMutation({ pageId: typeof pageId === 'string' ? pageId : hexOf(pageId), actorId: hexOf(actor._id) });

    it('allows with a frozen scope that names the page and only this storage can read, and answers the Page it allowed', async () => {
      const page = await insertRawPage({ status: 'published', grant: GRANT_PUBLIC, creator: owner._id });
      const scope = await mutate(page);
      if (scope.kind !== 'allowed') throw new Error('expected allowed');
      expect(scope).toMatchObject({ pageId: hexOf(page), purpose: 'relation-write' });
      expect(Object.isFrozen(scope)).toBe(true);

      // The page is read once, by the authorization; the response reuses it (even if the stored row moved on).
      const lookups = jest.spyOn(crowi.model('Page'), 'findPageByIdAndGrantedUser');
      await collectionOf('pages').updateOne({ _id: page }, { $set: { path: '/moved-after-authorization' } });
      const row = await repository.readMutationResponse(scope);
      expect(lookups).not.toHaveBeenCalled();
      expect(row.id).toBe(hexOf(page));
      expect(row.path).not.toBe('/moved-after-authorization');
    });

    it('refuses a clone of the scope, a scope of another repository and a view scope', async () => {
      const page = await insertRawPage({ status: 'published', grant: GRANT_PUBLIC, creator: owner._id });
      const scope = await mutate(page);
      if (scope.kind !== 'allowed') throw new Error('expected allowed');
      await expect(repository.readMutationResponse({ ...scope })).rejects.toThrow();
      await expect(createMongoosePageRepository(crowi.model('Page')).readMutationResponse(scope)).rejects.toThrow();
      expect(() => repository.mutationStorage.remember(scope, {} as never)).toThrow();
    });

    it('answers hidden or forbidden like the related gate, without a scope, and rejects what it cannot classify', async () => {
      const ownerOnly = await insertRawPage({ status: 'published', grant: GRANT_OWNER, creator: owner._id });
      expect(await mutate(ownerOnly)).toEqual({ kind: 'forbidden' });
      expect(await mutate(newId())).toEqual({ kind: 'hidden' });
      await expect(mutate('not-an-object-id')).rejects.toThrow();
    });

    it('checks that the page exists on the primary', async () => {
      const page = await insertRawPage({ status: 'published', grant: GRANT_PUBLIC, creator: owner._id });
      expect(await repository.existsForRelationWrite(hexOf(page))).toBe(true);
      expect(await repository.existsForRelationWrite(hexOf(newId()))).toBe(false);
    });
  });
});
