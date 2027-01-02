import { Types } from 'mongoose';

import type { UserDocument, UserModel } from 'src/models/user';
import { isValidObjectId } from 'src/util/object-id';
import { toPlainPageUserSource } from 'src/util/ts-rest-helpers';

import type { UserProfileRow, UserRepository } from '../user-repository';

export const toUserProfileRow = (user: UserDocument): UserProfileRow => ({
  id: user._id.toString(),
  username: user.username,
  name: user.name,
  email: user.email,
  image: user.image,
  introduction: user.introduction,
  createdAt: user.createdAt,
  admin: user.admin,
  status: user.status,
});

export const createMongooseUserRepository = (users: UserModel): UserRepository => ({
  findActiveByIds: async (ids) => (await users.findUsersByIds(ids.map((id) => new Types.ObjectId(id)))).map(toUserProfileRow),
  findByUsername: async (username) => {
    const user = await users.findUserByUsername(username);
    return user ? toUserProfileRow(user) : null;
  },
  findById: async (id) => {
    if (!Types.ObjectId.isValid(id)) return null;
    const user = await users.findById(id);
    return user ? toUserProfileRow(user) : null;
  },
  findByUsernames: async (usernames) => {
    if (usernames.length === 0) return [];
    return (await users.find({ username: { $in: [...usernames] } }).exec()).map(toUserProfileRow);
  },
  findByIds: async (ids) => {
    const valid = ids.filter(isValidObjectId);
    if (valid.length === 0) return [];
    return (await users.find({ _id: { $in: valid.map((id) => new Types.ObjectId(id)) } }).exec()).map(toUserProfileRow);
  },
  findPageChildUpdatersByIds: async (ids) => {
    if (ids.length === 0) return [];
    const rows = await users
      .find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } })
      .select('username name email image createdAt status')
      .lean()
      .exec();
    return rows.map((row) => toPlainPageUserSource(row as Parameters<typeof toPlainPageUserSource>[0]));
  },
});
