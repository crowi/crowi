import type { PageUser } from '@crowi/api-contract';
import { UserEmailSchema, UserPublicStatus } from '@crowi/api-contract';

/** Lives here because this module may import only the contract; `reserved-account-email` is where the rule is used from. */
export const IMPORT_EMAIL_DOMAIN = 'import.invalid';

export function isReservedImportEmail(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const address = value.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  if (at < 0) return false;
  const domain = address.slice(at + 1).replace(/\.+$/, '');
  return domain === IMPORT_EMAIL_DOMAIN || domain.endsWith(`.${IMPORT_EMAIL_DOMAIN}`);
}

export const toISOStringOrNull = (date: unknown): string | null => {
  if (!date) return null;
  return date instanceof Date ? date.toISOString() : String(date);
};

export const isDeletedUserStatus = (status: number | undefined): boolean => status === UserPublicStatus.DELETED;

/** Blank profile of a logically deleted user. Blank values cannot be mistaken for stored ones. */
export const DELETED_USER_PROFILE = { name: '', username: '', email: '', image: null, introduction: '', deleted: true as const };

/**
 * A stored email that is not email-shaped (a legacy suspend wrote `-`) would fail the response schema, so it is blanked on the
 * wire; an imported person's placeholder address is blanked too.
 */
export const publicEmail = (email: string | null | undefined): string =>
  email != null && UserEmailSchema.safeParse(email).success && !isReservedImportEmail(email) ? email : '';

/** A user as plain values: the id already a string, profile fields as stored (possibly missing). */
export type NormalizedPageUserSource = Readonly<{
  id: string;
  username?: string | null;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  createdAt?: Date | string | null;
  status?: number;
}>;

export const toNormalizedPageUser = (user: NormalizedPageUserSource): PageUser => {
  const createdAt = toISOStringOrNull(user.createdAt) || new Date().toISOString();
  const { id } = user;
  if (isDeletedUserStatus(user.status)) {
    const { name, username, email, image, deleted } = DELETED_USER_PROFILE;
    return { _id: id, id, name, username, email, image, createdAt, deleted };
  }
  return {
    _id: id,
    id,
    username: user.username ?? '',
    name: user.name ?? '',
    email: publicEmail(user.email),
    image: user.image || null,
    createdAt,
  };
};
