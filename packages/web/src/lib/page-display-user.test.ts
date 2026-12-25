// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Page, PageListRow, PageUser, PageWithRevision, Revision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { displayUserHref, displayUserName, isDeletedDisplayUser, resolveDisplayUser } from './page-display-user';

const ALICE: PageUser = { _id: 'u-alice', username: 'alice', name: 'Alice', email: 'alice@example.com', createdAt: '2026-01-01T00:00:00.000Z' };
const BOB: PageUser = { _id: 'u-bob', username: 'bob', name: 'Bob', email: 'bob@example.com', createdAt: '2026-01-01T00:00:00.000Z' };
const CAROL: PageUser = { _id: 'u-carol', username: 'carol', name: 'Carol', email: 'carol@example.com', createdAt: '2026-01-01T00:00:00.000Z' };

function makeRevision(overrides: Partial<Revision> = {}): Revision {
  return {
    _id: 'rev-1',
    path: '/docs/example',
    body: '# hi',
    format: 'markdown',
    createdAt: '2026-05-01T00:00:00.000Z',
    contentType: 'markdown',
    ...overrides,
  };
}

function makePage(overrides: Partial<Page> = {}): Page {
  return {
    _id: 'page-1',
    path: '/docs/example',
    commentCount: 0,
    createdAt: '2026-05-01T00:00:00.000Z',
    likerCount: 0,
    seenUsersCount: 0,
    isLiked: false,
    contentType: 'markdown',
    ...overrides,
  };
}

describe('resolveDisplayUser', () => {
  it('prefers lastUpdateUser over creator and the revision author', () => {
    const page = makePage({ lastUpdateUser: BOB, creator: ALICE, revision: makeRevision({ author: CAROL }) });
    expect(resolveDisplayUser(page)).toEqual(BOB);
  });

  it('falls back to creator when lastUpdateUser is an unpopulated bare id string', () => {
    const page = makePage({ lastUpdateUser: 'u-bob', creator: ALICE, revision: makeRevision({ author: CAROL }) });
    expect(resolveDisplayUser(page)).toEqual(ALICE);
  });

  it('falls back to the revision author when neither lastUpdateUser nor creator are populated (regression: the drifted duplicates in PageListItem/SearchHitItem dropped this fallback)', () => {
    const page = makePage({ lastUpdateUser: 'u-bob', creator: null, revision: makeRevision({ author: CAROL }) });
    expect(resolveDisplayUser(page)).toEqual(CAROL);
  });

  it('returns null when nothing is populated, including an unpopulated revision id string', () => {
    const page = makePage({ lastUpdateUser: null, creator: null, revision: 'rev-1' });
    expect(resolveDisplayUser(page)).toBeNull();
  });

  it('returns null when the revision is populated but its author is null', () => {
    const page = makePage({ lastUpdateUser: null, creator: null, revision: makeRevision({ author: null }) });
    expect(resolveDisplayUser(page)).toBeNull();
  });

  it('returns null when creator/lastUpdateUser are unpopulated and revision itself is absent', () => {
    const page = makePage({ lastUpdateUser: 'u-bob', creator: 'u-alice' });
    expect(resolveDisplayUser(page)).toBeNull();
  });

  it('accepts the PageWithRevision shape (revision always a populated object) unchanged', () => {
    const page: PageWithRevision = {
      _id: 'page-1',
      path: '/docs/example',
      commentCount: 0,
      createdAt: '2026-05-01T00:00:00.000Z',
      likerCount: 0,
      seenUsersCount: 0,
      isLiked: false,
      contentType: 'markdown',
      creator: null,
      lastUpdateUser: null,
      revision: makeRevision({ author: CAROL }),
    };
    expect(resolveDisplayUser(page)).toEqual(CAROL);
  });

  it('uses the author of a body-less list-row revision when no page user is populated, and still prefers lastUpdateUser', () => {
    const revision = {
      _id: 'rev-1',
      path: '/docs/example',
      format: 'markdown',
      createdAt: '2026-05-01T00:00:00.000Z',
      contentType: 'markdown' as const,
      author: CAROL,
    };
    const row: PageListRow = { ...makePage({ lastUpdateUser: 'u-bob', creator: null }), revision };
    expect(resolveDisplayUser(row)).toEqual(CAROL);
    expect(resolveDisplayUser({ ...row, lastUpdateUser: BOB })).toEqual(BOB);
  });
});

describe('deleted user display', () => {
  const GONE: PageUser = {
    _id: 'u-gone',
    id: 'u-gone',
    username: '',
    name: '',
    email: '',
    image: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    deleted: true as const,
  };

  it('labels a deleted user with the shared text and gives it no profile link', () => {
    expect(displayUserName(GONE)).toBe(m['users.deleted_user']());
    expect(displayUserHref(GONE)).toBeNull();
    expect(isDeletedDisplayUser(GONE)).toBe(true);
  });

  it('keeps name, then username, then the fallback for everyone else, and links only users with a username', () => {
    expect(displayUserName(ALICE)).toBe('Alice');
    expect(displayUserName({ username: 'bare' })).toBe('bare');
    expect(displayUserName({ name: '', username: '' }, '?')).toBe('?');
    expect(displayUserHref(ALICE)).toBe('/user/alice');
    expect(displayUserHref({ name: 'No Username' })).toBeNull();
  });

  it('treats a deleted last updater as resolved and does not fall through to the creator', () => {
    const page = makePage({ creator: ALICE, lastUpdateUser: GONE });
    expect(resolveDisplayUser(page)).toBe(GONE);
  });
});
