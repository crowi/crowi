import type { MemberListResult } from 'src/service/member-list';

import { handleMemberList } from './member-list';

const pager = { prev: null, next: 24, offset: 0 };
const resultOf = (rows: MemberListResult['rows'], total = rows.length): MemberListResult => ({ rows, total, pager });

describe('member list http handler', () => {
  it('projects only the public member fields and keeps pager and total', async () => {
    const listMembers = jest.fn(async () => resultOf([{ id: 'a'.repeat(24), username: 'alice', name: 'Alice', image: 'https://img.test/a.png' }], 90));
    const body = await handleMemberList({ q: 'al', limit: 24, offset: 0 }, listMembers);
    expect(listMembers).toHaveBeenCalledWith({ q: 'al', limit: 24, offset: 0 });
    expect(body).toEqual({ users: [{ _id: 'a'.repeat(24), username: 'alice', name: 'Alice', image: 'https://img.test/a.png' }], pager, total: 90 });
  });

  it('serializes missing values as omitted, null as null and a missing image as null', async () => {
    const extra = { id: 'c'.repeat(24), username: 'x', name: 'X', email: 'x@example.com', admin: true } as MemberListResult['rows'][number];
    const listMembers = async () =>
      resultOf([
        { id: '1'.repeat(24) },
        { id: '2'.repeat(24), username: null, name: null, image: null },
        { id: '3'.repeat(24), username: 'u', image: 'i' },
        extra,
      ]);
    const body = await handleMemberList({ limit: 24, offset: 0 }, listMembers);
    const json = JSON.parse(JSON.stringify(body)) as { users: Record<string, unknown>[] };
    expect(json.users[0]).toEqual({ _id: '1'.repeat(24), image: null });
    expect(Object.hasOwn(json.users[0], 'username')).toBe(false);
    expect(Object.hasOwn(json.users[0], 'name')).toBe(false);
    expect(json.users[1]).toEqual({ _id: '2'.repeat(24), username: null, name: null, image: null });
    expect(json.users[2]).toEqual({ _id: '3'.repeat(24), username: 'u', image: 'i' });
    expect(Object.keys(json.users[3]).sort()).toEqual(['_id', 'image', 'name', 'username']);
  });

  it('propagates a service rejection', async () => {
    const failure = new Error('boom');
    await expect(
      handleMemberList({ limit: 1, offset: 0 }, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});
