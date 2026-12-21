import { Types } from 'mongoose';
import { crowi } from 'src/test/setup';
import { PageUserSchema, UserPublicSchema, UserPublicStatus } from '@crowi/api-contract';
import {
  actorFromUser,
  isDraftHiddenFrom,
  isPopulatedUserRef,
  resolveGrantedRevisionOwner,
  resolvePageUser,
  toAdminUserPublic,
  toPageUser,
  toUserPublic,
} from './ts-rest-helpers';

/**
 * feature-plugin-renderer-mermaid spec §6 — every authenticated renderer
 * call site (`Revision.prepareRevision`, `page.ts`/`revision.ts`'s
 * `computeRevisionRenderArtifactsAsync` calls, `page-preview.ts`'s
 * `run()` call) builds its `RenderActor` through this single shared
 * helper. Covered directly here (pure function, no DB/HTTP needed) so
 * the 5 call sites don't each need their own shape-correctness test —
 * see the handler/model test files for the "is this helper actually
 * wired in at the call site" half (`page.test.ts`, `revision.test.ts`,
 * `page-preview.test.ts`, `models/revision.test.ts`).
 */
describe('actorFromUser', () => {
  it('maps a user whose _id is a Mongoose ObjectId to a RenderActor', () => {
    const id = new Types.ObjectId();
    expect(actorFromUser({ _id: id })).toEqual({ kind: 'user', userId: id.toString() });
  });

  it('maps a user whose _id is already a string to a RenderActor', () => {
    const id = new Types.ObjectId().toString();
    expect(actorFromUser({ _id: id })).toEqual({ kind: 'user', userId: id });
  });

  it('never returns the "anonymous" or "system" variant — every real call site is authenticated', () => {
    const actor = actorFromUser({ _id: new Types.ObjectId() });
    expect(actor.kind).toBe('user');
  });
});

describe('P-6 のcrowi引数、実snapshot、deny/null、throw伝播、D-4(5)', () => {
  const viewer = { _id: new Types.ObjectId() } as never;
  const viewerId = (viewer as { _id: Types.ObjectId })._id;
  const marker = { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} };

  const snapshot = (fields: Record<string, unknown>) => ({ _id: new Types.ObjectId(), status: 'published', grant: 1, grantedUsers: [], ...fields });
  const modelReturning = (page: unknown) => ({ findById: () => ({ exec: async () => page }) });
  const resolve = (page: unknown) => resolveGrantedRevisionOwner(crowi, modelReturning(page), new Types.ObjectId(), viewer);

  afterEach(() => jest.restoreAllMocks());

  describe('returns the Page the caller may read, across every status a reader can reach', () => {
    it('P-6 のcrowi引数、実snapshot、deny/null、throw伝播、D-4(5)', async () => {
      const other = new Types.ObjectId();
      for (const page of [
        snapshot({}),
        snapshot({ grant: 2, creator: other, grantedUsers: [viewerId] }),
        snapshot({ grant: 4, creator: viewerId }),
        snapshot({ status: 'draft', creator: viewerId }),
        snapshot({ status: 'deleted' }),
        snapshot({ status: 'wip' }),
      ]) {
        expect(await resolve(page)).toBe(page);
      }
    });
  });

  describe('returns null for every refusal: forbidden, a foreign or creator-less draft, a page mid-move or mid-transition', () => {
    it('P-6 のcrowi引数、実snapshot、deny/null、throw伝播、D-4(5)', async () => {
      const other = new Types.ObjectId();
      for (const page of [
        snapshot({ grant: 2, creator: other, grantedUsers: [] }),
        snapshot({ status: 'draft', creator: other }),
        snapshot({ status: 'draft', grant: 2 }),
        snapshot({ status: 'renaming' }),
        snapshot({ accessPolicyTransition: marker }),
        snapshot({ status: 'no-such-status' }),
      ]) {
        expect(await resolve(page)).toBeNull();
      }
    });
  });

  describe('hides a non-public Page with no creator even when the caller is listed on it', () => {
    it('P-6 のcrowi引数、実snapshot、deny/null、throw伝播、D-4(5)', async () => {
      for (const creator of [null, undefined, 'not-an-id']) {
        expect(await resolve(snapshot({ grant: 2, creator, grantedUsers: [viewerId] }))).toBeNull();
      }
    });
  });

  describe('answers null with nothing to decide: no page ref, or no such Page', () => {
    it('P-6 のcrowi引数、実snapshot、deny/null、throw伝播、D-4(5)', async () => {
      expect(await resolveGrantedRevisionOwner(crowi, modelReturning(snapshot({})), null, viewer)).toBeNull();
      expect(await resolve(null)).toBeNull();
    });
  });

  describe('lets a database or authorization failure reach the caller instead of answering null', () => {
    it('P-6 のcrowi引数、実snapshot、deny/null、throw伝播、D-4(5)', async () => {
      const failing = { findById: () => ({ exec: async () => Promise.reject(new Error('driver down')) }) };
      await expect(resolveGrantedRevisionOwner(crowi, failing, new Types.ObjectId(), viewer)).rejects.toThrow('driver down');

      const readAdapter = await import('src/service/page-authorization-read');
      jest.spyOn(readAdapter, 'authorizePageRead').mockRejectedValue(new Error('authorization down'));
      await expect(resolve(snapshot({}))).rejects.toThrow('authorization down');
    });
  });
});

describe('isDraftHiddenFrom (RFC-0026 draft helper)', () => {
  const viewer = { _id: new Types.ObjectId() } as never;

  it('answers the draft wrapper from ids alone', () => {
    const own = { status: 'draft', creator: (viewer as { _id: Types.ObjectId })._id };
    expect(isDraftHiddenFrom(own as never, viewer)).toBe(false);
    expect(isDraftHiddenFrom({ status: 'draft', creator: new Types.ObjectId() } as never, viewer)).toBe(true);
    expect(isDraftHiddenFrom({ status: 'draft' } as never, viewer)).toBe(true);
    expect(isDraftHiddenFrom({ status: 'published' } as never, null)).toBe(false);
  });
});

describe('deleted user display (toPageUser / toUserPublic)', () => {
  const stored = (status: number | undefined, overrides: Record<string, unknown> = {}) => ({
    _id: new Types.ObjectId(),
    username: 'old-name',
    name: 'Old Name',
    email: 'old@example.com',
    image: 'https://example.com/old.png',
    introduction: 'old intro',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    admin: false,
    status,
    ...overrides,
  });
  const DELETED_PROFILE = { name: '', username: '', email: '', image: null, deleted: true };

  it.each([
    UserPublicStatus.REGISTERED,
    UserPublicStatus.ACTIVE,
    UserPublicStatus.SUSPENDED,
    UserPublicStatus.INVITED,
    undefined,
  ])('returns the stored profile and no deleted marker for status %s', (status) => {
    const user = stored(status);
    const page = toPageUser(user);
    expect(page).toMatchObject({
      _id: String(user._id),
      id: String(user._id),
      username: 'old-name',
      name: 'Old Name',
      email: 'old@example.com',
      image: user.image,
    });
    expect(page).not.toHaveProperty('deleted');
    const pub = toUserPublic(user);
    expect(pub).toMatchObject({ username: 'old-name', introduction: 'old intro', status });
    expect(pub).not.toHaveProperty('deleted');
    expect(PageUserSchema.parse(page)).toBeTruthy();
    expect(UserPublicSchema.parse(pub)).toBeTruthy();
  });

  it('blanks the profile of a deleted user, keeps the real id, and gives two deleted users different ids', () => {
    const a = stored(UserPublicStatus.DELETED);
    const b = stored(UserPublicStatus.DELETED, { admin: true });
    expect(toPageUser(a)).toEqual({ _id: String(a._id), id: String(a._id), ...DELETED_PROFILE, createdAt: '2026-01-01T00:00:00.000Z' });
    expect(toUserPublic(b)).toMatchObject({ _id: String(b._id), ...DELETED_PROFILE, introduction: '', admin: true, status: UserPublicStatus.DELETED });
    expect(toPageUser(a)._id).not.toBe(toPageUser(b)._id);
    expect(PageUserSchema.parse(toPageUser(a))).toBeTruthy();
    expect(UserPublicSchema.parse(toUserPublic(a))).toBeTruthy();
  });

  it('treats a deleted row that lost its username and email as deleted', () => {
    const { username: _u, email: _e, ...row } = stored(UserPublicStatus.DELETED);
    expect(toPageUser(row)).toMatchObject(DELETED_PROFILE);
    expect(resolvePageUser(row)).toMatchObject(DELETED_PROFILE);
  });

  it('blanks an email that is not email-shaped (a legacy suspend wrote "-") without touching other users', () => {
    expect(toPageUser(stored(UserPublicStatus.SUSPENDED, { email: '-' })).email).toBe('');
    expect(toUserPublic(stored(UserPublicStatus.SUSPENDED, { email: '-' })).email).toBe('');
    expect(toPageUser(stored(UserPublicStatus.ACTIVE)).email).toBe('old@example.com');
  });

  it('does not change its input', () => {
    const user = stored(UserPublicStatus.DELETED);
    const snapshot = structuredClone(user);
    toPageUser(user);
    toUserPublic(user);
    expect(user).toEqual(snapshot);
  });

  it('toAdminUserPublic keeps the stored identity of a deleted user and its raw email', () => {
    const user = stored(UserPublicStatus.DELETED, { email: '-' });
    const admin = toAdminUserPublic(user);
    expect(admin).toMatchObject({ username: 'old-name', name: 'Old Name', email: '-', status: UserPublicStatus.DELETED });
    expect(admin).not.toHaveProperty('deleted');
  });

  it('isPopulatedUserRef rejects ObjectId, string and null', () => {
    expect(isPopulatedUserRef(new Types.ObjectId())).toBe(false);
    expect(isPopulatedUserRef(String(new Types.ObjectId()))).toBe(false);
    expect(isPopulatedUserRef(null)).toBe(false);
    expect(isPopulatedUserRef(stored(undefined))).toBe(true);
  });
});
