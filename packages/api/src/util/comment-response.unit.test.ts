import type { PageCommentRow } from 'src/repository/comment-repository';
import { DELETED_USER_PROFILE } from 'src/util/response-fields';

import { COMMENT_POSITION_DEFAULT, toCommentResponse } from './comment-response';

const base: PageCommentRow = {
  id: 'a'.repeat(24),
  pageId: 'b'.repeat(24),
  revisionId: 'c'.repeat(24),
  creator: { kind: 'none' },
  comment: 'hello',
  commentPosition: 4,
  createdAt: new Date(Date.UTC(2026, 0, 1)),
};
const creatorId = 'd'.repeat(24);

describe('comment response projection', () => {
  it('projects the stored fields', () => {
    expect(toCommentResponse(base)).toEqual({
      _id: base.id,
      page: base.pageId,
      creator: null,
      revision: base.revisionId,
      comment: 'hello',
      commentPosition: 4,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('defaults a missing position and time', () => {
    const body = toCommentResponse({ ...base, commentPosition: undefined, createdAt: undefined });
    expect(body.commentPosition).toBe(COMMENT_POSITION_DEFAULT);
    expect(body.createdAt).toBe(new Date(0).toISOString());
    expect(toCommentResponse({ ...base, createdAt: null }).createdAt).toBe(new Date(0).toISOString());
  });

  it('projects the three kinds of creator', () => {
    expect(toCommentResponse({ ...base, creator: { kind: 'reference', value: '[object Object]' } }).creator).toBe('[object Object]');
    expect(toCommentResponse({ ...base, creator: { kind: 'none' } }).creator).toBeNull();
    const user = toCommentResponse({
      ...base,
      creator: {
        kind: 'user',
        user: { id: creatorId, username: 'ann', name: 'Ann', email: 'ann@example.com', image: 'a.png', createdAt: base.createdAt, status: 2 },
      },
    }).creator;
    expect(user).toEqual({
      _id: creatorId,
      id: creatorId,
      username: 'ann',
      name: 'Ann',
      email: 'ann@example.com',
      image: 'a.png',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('marks a deleted creator, blanks an invalid email, and does not change its input', () => {
    const row: PageCommentRow = { ...base, creator: { kind: 'user', user: { id: creatorId, username: 'x', email: '-', status: 4 } } };
    const snapshot = JSON.stringify(row);
    const { introduction: _introduction, ...pageUserMarker } = DELETED_USER_PROFILE;
    expect(toCommentResponse(row).creator).toMatchObject({ ...pageUserMarker, _id: creatorId });
    expect(toCommentResponse({ ...row, creator: { kind: 'user', user: { id: creatorId, username: 'x', email: '-', status: 2 } } }).creator).toMatchObject({
      email: '',
    });
    expect(JSON.stringify(row)).toBe(snapshot);
  });

  it('converts a legacy stored time at projection time: a Date and a string pass, a falsy value is the epoch', () => {
    expect(toCommentResponse({ ...base, createdAt: '2026-02-03T00:00:00.000Z' }).createdAt).toBe('2026-02-03T00:00:00.000Z');
    expect(toCommentResponse({ ...base, createdAt: 0 }).createdAt).toBe(new Date(0).toISOString());
    expect(toCommentResponse({ ...base, createdAt: '' }).createdAt).toBe(new Date(0).toISOString());
  });

  it('converts a legacy creator time of a user to the same string as before', () => {
    const creator = (createdAt: unknown) =>
      toCommentResponse({
        ...base,
        creator: { kind: 'user', user: { id: creatorId, username: 'ann', name: 'Ann', email: 'ann@example.com', createdAt, status: 2 } },
      }).creator;
    expect(creator(new Date(Date.UTC(2025, 5, 1))) as { createdAt: string }).toMatchObject({ createdAt: '2025-06-01T00:00:00.000Z' });
    expect(creator('2025-06-01T00:00:00.000Z') as { createdAt: string }).toMatchObject({ createdAt: '2025-06-01T00:00:00.000Z' });
  });
});
