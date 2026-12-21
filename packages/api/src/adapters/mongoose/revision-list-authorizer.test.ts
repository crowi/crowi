import { Types } from 'mongoose';

import { createPageRevisionReadAuthorizer } from 'src/adapters/mongoose/revision-list-authorizer';
import { crowi } from 'src/test/setup';

describe('createPageRevisionReadAuthorizer', () => {
  const viewerId = new Types.ObjectId();
  const ids = () => [new Types.ObjectId(), new Types.ObjectId()] as const;
  const inserted: Types.ObjectId[] = [];

  beforeAll(async () => {
    const User = crowi.model('User');
    await User.collection.insertOne({
      _id: viewerId,
      username: 'rl-authorizer',
      email: 'rl-authorizer@example.com',
      status: User.STATUS_ACTIVE,
      createdAt: new Date(),
    } as never);
  });
  afterAll(async () => {
    await crowi.model('User').collection.deleteMany({ _id: viewerId } as never);
    await crowi.model('Page').collection.deleteMany({ _id: { $in: inserted } } as never);
  });

  const pageWith = async (revision: Types.ObjectId | null, currentRevision: Types.ObjectId | null): Promise<Types.ObjectId> => {
    const _id = new Types.ObjectId();
    inserted.push(_id);
    await crowi.model('Page').collection.insertOne({
      _id,
      path: `/rl-authorizer/${_id.toHexString()}`,
      revision,
      currentRevision,
      status: 'published',
      grant: 1,
      redirectTo: null,
      creator: viewerId,
      grantedUsers: [viewerId],
    } as never);
    return _id;
  };

  const authorize = (pageId: Types.ObjectId) => createPageRevisionReadAuthorizer(crowi)({ pageId: pageId.toHexString(), actorId: viewerId.toHexString() });

  it('hands over the page and both canonical pointers in order', async () => {
    const [revision, current] = ids();
    const pageId = await pageWith(revision, current);
    expect(await authorize(pageId)).toEqual({
      kind: 'allowed',
      scope: { pageId: pageId.toHexString(), canonicalRevisionIds: [revision.toHexString(), current.toHexString()] },
    });
  });

  it.each(['revision', 'currentRevision'] as const)('drops a null %s and keeps the other pointer', async (nulled) => {
    const [pointer] = ids();
    const pageId = await pageWith(nulled === 'revision' ? null : pointer, nulled === 'revision' ? pointer : null);
    expect(await authorize(pageId)).toEqual({ kind: 'allowed', scope: { pageId: pageId.toHexString(), canonicalRevisionIds: [pointer.toHexString()] } });
  });

  it('hands over no pointers when both are null', async () => {
    const pageId = await pageWith(null, null);
    expect(await authorize(pageId)).toEqual({ kind: 'allowed', scope: { pageId: pageId.toHexString(), canonicalRevisionIds: [] } });
  });

  it('hides a page that does not exist', async () => {
    expect(await authorize(new Types.ObjectId())).toEqual({ kind: 'hidden' });
  });
});
