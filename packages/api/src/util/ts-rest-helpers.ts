import type { PageUser, UserPublic } from '@crowi/api-contract';
import type { RenderActor } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageDocument, ReadAuthorizedPageRow } from 'src/models/page';
import { isDraftStatusHiddenFrom, pageCreatorId } from 'src/models/page-visibility';
import type { UserDocument } from 'src/models/user';
import type { BookmarkListMetadata } from 'src/repository/bookmark-repository';
import { isValidObjectId } from './object-id';
import { DELETED_USER_PROFILE, isDeletedUserStatus, type NormalizedPageUserSource, toISOStringOrNull, toNormalizedPageUser } from './response-fields';
import { buildUserPublicResponse, toUserPublicResponse, type UserPublicSource } from './user-public-response';

/**
 * A User row as it appears after populate or a lean/select read. `status` is a required key (it may be
 * `undefined`) so every fetch path has to decide whether to read it; a missing status means ACTIVE, the schema default.
 */
export interface PopulatedUserRef {
  _id: Types.ObjectId | string;
  username?: string;
  name?: string;
  email?: string;
  image?: string | null;
  introduction?: string;
  createdAt?: Date;
  admin?: boolean;
  status: number | undefined;
}

/** Shape of a populated User as it appears on Mongoose documents that have `creator` / `lastUpdateUser` / `revision.author` populated. */
export type PopulatedUser = PopulatedUserRef & { username: string; name: string; email: string };

export type PopulatedUserPublic = PopulatedUserRef;

export { DELETED_USER_PROFILE, isDeletedUserStatus, toISOStringOrNull };

export const toStringId = (id: Types.ObjectId | string): string => {
  return typeof id === 'string' ? id : id.toString();
};

/** Build the `RenderActor` every authenticated call site passes to the renderer (feature-plugin-renderer-mermaid spec §6). */
export const actorFromUser = (user: { _id: Types.ObjectId | string }): RenderActor => ({ kind: 'user', userId: toStringId(user._id) });

/** The plain values of a populated User row, for `toNormalizedPageUser`; the ObjectId is turned into a string here. */
export const toPlainPageUserSource = (user: PopulatedUserRef): NormalizedPageUserSource => ({
  id: toStringId(user._id),
  username: user.username,
  name: user.name,
  email: user.email,
  image: user.image,
  createdAt: user.createdAt,
  status: user.status,
});

export const toPageUser = (user: PopulatedUserRef): PageUser => toNormalizedPageUser(toPlainPageUserSource(user));

const toUserPublicSource = (user: UserDocument | PopulatedUserRef): UserPublicSource => ({
  id: toStringId(user._id),
  username: user.username,
  name: user.name,
  email: user.email,
  image: user.image,
  introduction: user.introduction,
  createdAt: user.createdAt,
  admin: user.admin,
  status: user.status,
});

export const toUserPublic = (user: UserDocument | PopulatedUserRef): UserPublic => toUserPublicResponse(toUserPublicSource(user));

/** Admin screens show the stored identity of every account, deleted ones included, so nothing is blanked. */
export const toAdminUserPublic = (user: UserDocument | PopulatedUserRef): UserPublic =>
  buildUserPublicResponse(toUserPublicSource(user), (stored) => stored ?? '');

/** A deleted user, or a populated one with the profile a response needs, as a PageUser; `null` when the reference is not a populated User row. */
export const resolvePageUser = (value: unknown): PageUser | null => {
  const source = resolvePageUserSource(value);
  return source ? toNormalizedPageUser(source) : null;
};

/** `resolvePageUser`'s decision (what counts as a populated User) with the user left as plain values, not yet a response. */
export const resolvePageUserSource = (value: unknown): NormalizedPageUserSource | null => {
  if (!isPopulatedUserRef(value)) return null;
  return isDeletedUserStatus(value.status) || isPopulatedUser(value) ? toPlainPageUserSource(value) : null;
};

/**
 * A stored bookmark's `_id`, user and time as plain values. A populated user stays a user; any other value is kept as
 * the string reference the stored id would have been (a value that cannot be turned into one throws).
 */
export const toBookmarkListMetadata = (source: Readonly<{ _id: Types.ObjectId | string; user: unknown; createdAt?: Date | null }>): BookmarkListMetadata => {
  const user = resolvePageUserSource(source.user);
  return {
    id: toStringId(source._id),
    user: user ? { kind: 'user', user } : { kind: 'reference', value: toStringId(source.user as Types.ObjectId | string) },
    createdAt: source.createdAt instanceof Date ? source.createdAt : null,
  };
};

/** `resolvePageUser`'s counterpart for responses that carry a UserPublic. */
export const resolveUserPublic = (value: unknown): UserPublic | null => {
  const source = resolveUserPublicSource(value);
  return source ? toUserPublicResponse(source) : null;
};

/** `resolveUserPublic`'s decision (what counts as a populated User) with the user left as plain values, not yet a response. */
export const resolveUserPublicSource = (value: unknown): UserPublicSource | null => {
  if (!isPopulatedUserRef(value)) return null;
  return isDeletedUserStatus(value.status) || isPopulatedUser(value) ? toUserPublicSource(value) : null;
};

export { isValidObjectId };

/**
 * Heuristic for "this is a populated user document, not just an ObjectId".
 * The 4 ts-rest routes all need this; the loose form (only _id + username +
 * email) covers all current call sites.
 */
export const isPopulatedUser = (value: unknown): value is PopulatedUser => {
  return !!value && typeof value === 'object' && '_id' in value && 'username' in value && 'email' in value;
};

/** "A User row was populated here" — deliberately ignores username/email so a deleted row that lost them still counts. */
export const isPopulatedUserRef = (value: unknown): value is PopulatedUserRef => {
  return (
    !!value && typeof value === 'object' && '_id' in value && !(value instanceof Types.ObjectId) && (value as { _bsontype?: string })._bsontype !== 'ObjectId'
  );
};

/**
 * Standard 404 for "page not found OR not granted". Mapped to 404 (not 403)
 * so we do not leak page existence to callers without grant.
 */
export const pageNotFoundResponse = {
  status: 404 as const,
  body: { error: { code: 'PAGE_NOT_FOUND' as const, message: 'Page not found' as const } },
} as const;

/**
 * Standard 400 for an invalid page_id (not 24-char hex).
 */
export const invalidPageIdResponse = {
  status: 400 as const,
  body: { error: { code: 'INVALID_PAGE_ID' as const, message: 'Invalid page_id' } },
} as const;

/**
 * Standard 500 for an unexpected handler failure. Used by every admin
 * handler that wraps its body in try/catch and needs to surface a typed
 * `InternalServerError` shape (see `schemas/common.ts:InternalServerErrorSchema`).
 */
export const internalServerErrorResponse = {
  status: 500 as const,
  body: { error: { code: 'INTERNAL_ERROR' as const, message: 'Internal server error' as const } },
} as const;

/**
 * Minimum surface of the Page model that loadGrantedPage needs. We avoid
 * importing the full Page model type because crowi.model('Page') returns
 * a Mongoose Model with deeply-nested generics that would force every
 * caller to mirror the same type.
 */
interface PageModelLike {
  findPageByIdAndGrantedUser(pageId: string, user: UserDocument): Promise<PageDocument | null>;
}

type PageRefusal = { error: typeof pageNotFoundResponse | typeof invalidPageIdResponse };

export type LoadedGrantedPage = { page: PageDocument } | PageRefusal;

/** The one mapping from a by-id read to the standard 400 / 404, shared so that both loaders refuse alike. */
const loadPageOrRefusal = async <T>(pageId: string, read: () => Promise<T | null>): Promise<{ page: T } | PageRefusal> => {
  if (!isValidObjectId(pageId)) {
    return { error: invalidPageIdResponse };
  }
  try {
    const page = await read();
    if (!page) return { error: pageNotFoundResponse };
    return { page };
  } catch {
    return { error: pageNotFoundResponse };
  }
};

/**
 * Validate `pageId` and resolve a granted Page document, or return the
 * standard 400 / 404 response otherwise. Centralises the
 * isValidObjectId + findPageByIdAndGrantedUser + leak-prevention catch
 * pattern that ts-rest page-related routes (page / bookmark / comment /
 * revision / notification) all need.
 */
export const loadGrantedPage = (Page: PageModelLike, pageId: string, user: UserDocument): Promise<LoadedGrantedPage> =>
  loadPageOrRefusal(pageId, () => Page.findPageByIdAndGrantedUser(pageId, user));

interface PageAuthorizeByIdLike {
  authorizePageReadById(pageId: string, user: UserDocument): Promise<ReadAuthorizedPageRow>;
}

/**
 * `loadGrantedPage` for a caller that needs only the decision or the Page row's own fields: the same 400 / 404, without
 * reading the Page's users or Revision.
 */
export const loadReadablePageRow = (Page: PageAuthorizeByIdLike, pageId: string, user: UserDocument): Promise<{ page: ReadAuthorizedPageRow } | PageRefusal> =>
  loadPageOrRefusal(pageId, () => Page.authorizePageReadById(pageId, user));

/** Structural slice of the Page model `resolveGrantedRevisionOwner` needs. */
interface PageFindByIdLike {
  findById(id: Types.ObjectId): { exec(): Promise<unknown> };
}

/**
 * RFC-0004: a draft page is visible only to its author.
 *
 * This is a SECOND gate that has to run alongside the grant check, not a
 * refinement of it. A draft is created with `GRANT_PUBLIC`
 * (`handlers/draft.ts`), so `isGrantedFor` says yes to every authenticated
 * caller and this rule is the only thing keeping an unpublished body private.
 * Any route that resolves a page for reading — by id, or by the revision's
 * page ref — has to apply both, or it hands out drafts.
 *
 * Fails closed on a page with no `creator` (legacy / imported rows): an
 * unattributable draft is hidden from everyone rather than shown to anyone,
 * and `isCreator` would throw on the missing ref anyway.
 */
export const isDraftHiddenFrom = (page: PageDocument, user: UserDocument | null | undefined): boolean =>
  isDraftStatusHiddenFrom(page.status, pageCreatorId(page), user?._id);

/**
 * DC-5 (`feature-revision-page-ref`): resolve the page that OWNS a revision
 * via the revision's immutable `page` id ref, gated on the caller's read
 * authorization. `null` covers "no page ref" (orphaned pre-migration
 * revision — fail closed), "page gone", and every refusal alike — callers
 * respond 404 to hide existence either way. Shared by the revision routes and
 * comment.ts's by-revision listing so this security boundary's fail-closed
 * semantics has exactly one implementation. A database or authorization
 * failure is not a refusal and propagates to the caller's own catch.
 */
export const resolveGrantedRevisionOwner = async (
  crowi: Crowi,
  Page: PageFindByIdLike,
  pageId: Types.ObjectId | null | undefined,
  user: UserDocument,
): Promise<PageDocument | null> => {
  if (!pageId) return null;
  const page = (await Page.findById(pageId).exec()) as PageDocument | null;
  if (!page) return null;
  // Loaded on use: this module is imported by the Page model, which the authorization service reads through.
  const { authorizePageRead } = await import('src/service/page-authorization-read');
  const decision = await authorizePageRead(crowi, page, user._id, 'read', { lifecycle: 'any' });
  return decision === 'allow' ? page : null;
};
