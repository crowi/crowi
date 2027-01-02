import type { Types } from 'mongoose';

import type { UserModel } from 'src/models/user';
import { escapeRegExp } from 'src/util/regex';
import { toStringId } from 'src/util/ts-rest-helpers';

import type { MemberListRepository, MemberListRow } from '../member-list-repository';

// Legacy rows may lack `username` / `name` (they are not required by the model) or store an explicit null.
type StoredMemberListRow = {
  _id: Types.ObjectId | string;
  username?: string | null;
  name?: string | null;
  image?: string | null;
};

const toMemberListRow = (stored: StoredMemberListRow): MemberListRow => ({
  id: toStringId(stored._id),
  ...(stored.username !== undefined ? { username: stored.username } : {}),
  ...(stored.name !== undefined ? { name: stored.name } : {}),
  ...(stored.image !== undefined ? { image: stored.image } : {}),
});

export const createMongooseMemberListRepository = (userModel: UserModel): MemberListRepository => ({
  searchActive: async ({ q, limit, offset }) => {
    const rx = q ? { $regex: escapeRegExp(q), $options: 'i' } : null;
    const filter: Record<string, unknown> = {
      status: userModel.STATUS_ACTIVE,
      ...(rx ? { $or: [{ username: rx }, { name: rx }] } : {}),
    };

    const [total, stored] = await Promise.all([
      userModel.countDocuments(filter),
      userModel
        .find(filter)
        .select('username name image')
        // Case-insensitive name ordering; `username` breaks ties so the page boundaries are stable across
        // requests. The count above deliberately carries neither the collation nor the window.
        .collation({ locale: 'en', strength: 2 })
        .sort({ name: 1, username: 1 })
        .skip(offset)
        .limit(limit)
        .exec() as Promise<StoredMemberListRow[]>,
    ]);
    return { rows: stored.map(toMemberListRow), total };
  },
});
