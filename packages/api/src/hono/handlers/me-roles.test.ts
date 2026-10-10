import type { Types } from 'mongoose';
import { readEveryoneRole } from 'src/models/role';
import { clearCollections, collectionOf, hexOf, joinRole, makeRole } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createHonoApp } from '../app';
import { registerMeRoutes } from './me';

type Actor = { _id: Types.ObjectId; token: string };

let seq = 0;
async function makeActor(tag: string): Promise<Actor> {
  const n = seq++;
  const created = await createTestUser({
    name: `MR ${tag} ${n}`,
    username: `mr${tag}${n}${Date.now().toString(36)}`,
    email: `mr-${tag}-${n}-${Date.now()}@example.com`,
  });
  return { _id: created.user._id as Types.ObjectId, token: created.accessToken };
}

const nameOf = async (roleId: Types.ObjectId) => ((await collectionOf('roles').findOne({ _id: roleId })) as { displayName: string }).displayName;

describe('GET /me/roles (Hono)', () => {
  let hono: ReturnType<typeof createHonoApp>;
  const myRoles = (token: string | null) => hono.request('/me/roles', { headers: token === null ? {} : authHeaders(token) });

  beforeAll(() => {
    hono = createHonoApp();
    registerMeRoutes(hono, crowi);
  });

  afterEach(async () => {
    await clearCollections('userauthorizationstates', 'rolememberships', 'authorizationoperations');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
  });

  it('answers 401 when signed out', async () => {
    expect((await myRoles(null)).status).toBe(401);
  });

  it("lists only the caller's own active Roles by name, never another user's, an inactive one or everyone", async () => {
    const alice = await makeActor('own');
    const bob = await makeActor('other');
    const writers = await makeRole(crowi, 'writers');
    const archived = await makeRole(crowi, 'archived');
    const bobsOnly = await makeRole(crowi, 'bobs-only');
    await joinRole(crowi, writers, alice._id);
    await joinRole(crowi, archived, alice._id);
    await joinRole(crowi, bobsOnly, bob._id);
    await collectionOf('roles').updateOne({ _id: archived }, { $set: { status: 'inactive' } });

    const res = await myRoles(alice.token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ roles: [{ id: hexOf(writers), name: await nameOf(writers) }] });

    const bobs = await (await myRoles(bob.token)).json();
    expect(bobs).toEqual({ roles: [{ id: hexOf(bobsOnly), name: await nameOf(bobsOnly) }] });
    const everyone = await readEveryoneRole(crowi);
    expect(JSON.stringify(bobs)).not.toContain(hexOf(everyone?._id as Types.ObjectId));
  });

  it('answers an empty list to a user who belongs to no Role', async () => {
    const carol = await makeActor('none');
    expect(await (await myRoles(carol.token)).json()).toEqual({ roles: [] });
  });
});
