import type { Types } from 'mongoose';
import { readEveryoneRole } from 'src/models/role';
import { clearCollections, collectionOf, hexOf, joinRole, makeRole } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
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
    const everyone = await readEveryoneRole(crowi);
    const implicitRoles = [{ id: hexOf(everyone?._id as Types.ObjectId), name: everyone?.displayName }];
    expect(await res.json()).toEqual({ roles: [{ id: hexOf(writers), name: await nameOf(writers) }], implicitRoles });

    const bobs = await (await myRoles(bob.token)).json();
    expect(bobs).toEqual({ roles: [{ id: hexOf(bobsOnly), name: await nameOf(bobsOnly) }], implicitRoles });
    expect(bobs.roles.map((role: { id: string }) => role.id)).not.toContain(hexOf(everyone?._id as Types.ObjectId));
  });

  it('needs pages:read; no scope and profile:read alone are refused', async () => {
    const erin = await makeActor('scope');
    const readers = await makeRole(crowi, 'readers');
    await joinRole(crowi, readers, erin._id);
    const doc = (await collectionOf('users').findOne({ _id: erin._id })) as never;
    const tokenWith = (...scopes: string[]) =>
      createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: doc, scopes: scopes as never, clientId: 'crowi-cli' });

    for (const token of [tokenWith(), tokenWith('profile:read')]) {
      const refused = await myRoles(token);
      expect(refused.status).toBe(403);
      expect((await refused.json()).error.code).toBe('INSUFFICIENT_SCOPE');
    }

    const res = await myRoles(tokenWith('pages:read'));
    expect(res.status).toBe(200);
    const everyone = await readEveryoneRole(crowi);
    expect(await res.json()).toEqual({
      roles: [{ id: hexOf(readers), name: await nameOf(readers) }],
      implicitRoles: [{ id: hexOf(everyone?._id as Types.ObjectId), name: everyone?.displayName }],
    });
  });

  it('stops listing a Role the caller left', async () => {
    const frank = await makeActor('leave');
    const team = await makeRole(crowi, 'team');
    await joinRole(crowi, team, frank._id);
    expect((await (await myRoles(frank.token)).json()).roles).toHaveLength(1);
    await collectionOf('userauthorizationstates').updateOne({ userId: frank._id }, { $set: { roleIds: [] } });
    expect((await (await myRoles(frank.token)).json()).roles).toEqual([]);
  });

  it('answers an empty list to a user who belongs to no Role', async () => {
    const carol = await makeActor('none');
    const body = await (await myRoles(carol.token)).json();
    expect(body.roles).toEqual([]);
  });

  it('answers an empty implicitRoles when no everyone Role is active', async () => {
    const dave = await makeActor('noevery');
    await collectionOf('roles').updateOne({ normalizedName: 'everyone' }, { $set: { status: 'inactive' } });
    try {
      expect(await (await myRoles(dave.token)).json()).toEqual({ roles: [], implicitRoles: [] });
    } finally {
      await collectionOf('roles').updateOne({ normalizedName: 'everyone' }, { $set: { status: 'active' } });
    }
  });
});
