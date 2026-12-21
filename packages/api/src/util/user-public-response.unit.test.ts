import { DELETED_USER_PROFILE } from 'src/util/response-fields';

import { buildUserPublicResponse, toUserPublicResponse } from './user-public-response';

const created = new Date(Date.UTC(2026, 0, 1, 2, 3, 4));
const full = {
  id: 'a'.repeat(24),
  username: 'ann',
  name: 'Ann',
  email: 'ann@example.com',
  image: 'a.png',
  introduction: 'hi',
  createdAt: created,
  admin: true,
  status: 2,
};

describe('user public response projection', () => {
  it('projects every field and uses the id for both id keys', () => {
    expect(toUserPublicResponse(full)).toEqual({
      _id: full.id,
      id: full.id,
      username: 'ann',
      name: 'Ann',
      email: 'ann@example.com',
      image: 'a.png',
      introduction: 'hi',
      createdAt: created.toISOString(),
      admin: true,
      status: 2,
    });
  });

  it('defaults missing and null fields', () => {
    const now = Date.now();
    const body = toUserPublicResponse({ id: full.id, username: null, name: undefined, email: null });
    expect(body).toMatchObject({ username: '', name: '', email: '', image: null, introduction: '', admin: false, status: undefined });
    expect(Date.parse(body.createdAt)).toBeGreaterThanOrEqual(now - 1000);
  });

  it('blanks an email that is not email-shaped, and omits an unknown status', () => {
    expect(toUserPublicResponse({ ...full, email: '-' }).email).toBe('');
    expect(toUserPublicResponse({ ...full, status: 99 }).status).toBeUndefined();
  });

  it('overwrites the profile of a deleted user', () => {
    const body = toUserPublicResponse({ ...full, status: 4 });
    expect(body).toMatchObject({ ...DELETED_USER_PROFILE, id: full.id, status: 4 });
  });

  it('passes the stored email through the given mask, which is how admin screens keep it, and never overwrites a deleted user', () => {
    const asStored = (stored: string | null | undefined) => stored ?? '';
    expect(buildUserPublicResponse({ ...full, email: '-' }, asStored).email).toBe('-');
    expect(buildUserPublicResponse({ ...full, status: 4, email: 'gone@example.com' }, asStored)).toMatchObject({ username: 'ann', email: 'gone@example.com' });
  });

  it('does not change its input', () => {
    const source = { ...full };
    toUserPublicResponse(source);
    expect(source).toEqual(full);
  });
});
