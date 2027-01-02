import { Types } from 'mongoose';

import type { UserModel } from 'src/models/user';

import type { MemberListFixture } from './member-list-repository-contract';

const statusOf = (User: UserModel, state: string): number | undefined => {
  switch (state) {
    case 'active':
      return User.STATUS_ACTIVE;
    case 'registered':
      return User.STATUS_REGISTERED;
    case 'suspended':
      return User.STATUS_SUSPENDED;
    case 'deleted':
      return User.STATUS_DELETED;
    case 'invited':
      return User.STATUS_INVITED;
    default:
      return undefined;
  }
};

/**
 * Insert a fixture straight into the collection so a field the fixture leaves out stays out of the stored row
 * (a model write would fill it in). Returns a cleanup that removes exactly the fixture's ids.
 */
export const seedMemberListFixture = async (User: UserModel, fixture: MemberListFixture): Promise<() => Promise<void>> => {
  const ids = fixture.users.map((user) => new Types.ObjectId(user.id));
  const cleanup = async () => {
    await User.collection.deleteMany({ _id: { $in: ids } });
  };
  await cleanup();
  await User.collection.insertMany(
    fixture.users.map(({ id, state, ...stored }) => {
      const status = statusOf(User, state);
      return { ...stored, _id: new Types.ObjectId(id), ...(status !== undefined ? { status } : {}) };
    }) as never,
  );
  return cleanup;
};
