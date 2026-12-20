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

import { createPageReadAuthorizer } from './page-read-authorizer';

const GRANT_PUBLIC = 1;
const GRANT_OWNER = 4;
const everyoneId = async (): Promise<Types.ObjectId> => (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;

describe('createPageReadAuthorizer', () => {
  let authorize: ReturnType<typeof createPageReadAuthorizer>;
  let actor: { _id: Types.ObjectId };
  let owner: { _id: Types.ObjectId };

  beforeAll(() => {
    authorize = createPageReadAuthorizer(crowi);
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
});
